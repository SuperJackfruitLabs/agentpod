"""AgentPod live events for Hermes harness stations.

A bridge-mode station streams because the hub runs its turn over ACP and sends
the reader's devices `dev.agentpod.stream.delta` as text arrives. A harness-mode
station is its own Matrix client, and the hub never sees its turn
(`inbound.ts` returns before it does), so nothing streams. Hermes will not
stream into Matrix on its own either: `run_turn.py` hard-codes Matrix to
buffer-only, one message at the end of the turn.

This plugin closes that gap from inside Hermes. It observes the turn through
plugin hooks and sends the reader the same three to-device events the hub
sends, with the same bodies and the same pacing
(`apps/hub/src/services/matrix-as/live.ts` and `outbound.ts`), so a client
cannot tell which side of the hub a station is on.

Everything here is best-effort, like the hub's live channel: unencrypted
to-device, no retries, every failure swallowed. The room message Hermes sends
at the end of the turn is untouched, and is what a reader keeps.

Fleet reports. The hub's fleet Live Activity (the Lock Screen card) hears
about a bridge-mode turn from the hub's own bridge; a harness-mode turn it
never sees. So the plugin also reports each turn's lifecycle — started, each
tool step with its counts, the answer beginning to stream (no text), an
approval asked and answered, finished with its counts, and the event id of
its answer — to the node's fleet socket
(`~/.agentpod/fleet.sock`), one JSON line per event. The node forwards it to
the hub over its authenticated connection; the hub decides whose card it
belongs on. A report carries no more text than the card shows: a step title
cut to 60 characters, a question cut to 120.

The answer's event id is not given to plugins by any Hermes hook. Hermes's
Matrix adapter logs it — `Matrix: sent event %s to %s` — the moment the send
returns, so a logging handler reads it from there, in process and without a
network call. If Hermes ever changes that line the only loss is the turn's
counts on the answer's push; the contract test pins it.

Threading. Hermes runs each stream hook on its own worker thread, and the
turn hooks inline on the agent's thread. Every hook here only enqueues; one
sender thread owns all state and does all I/O, in arrival order. That keeps
`pre_tool_call`, which Hermes fails closed on timeout, from ever waiting on
the network. Fleet reports have their own thread, so a slow homeserver never
delays a report, and a report never waits more than half a second on the
node.
"""

from __future__ import annotations

import json
import logging
import os
import posixpath
import queue
import re
import socket
import threading
import time
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional

logger = logging.getLogger(__name__)

LIVE_DELTA_TYPE = "dev.agentpod.stream.delta"
THOUGHT_DELTA_TYPE = "dev.agentpod.thought.delta"
TOOL_UPDATE_TYPE = "dev.agentpod.tool.update"

# Sent on every request. Not cosmetic: id.agentpod.dev sits behind Cloudflare,
# which answers urllib's default `Python-urllib/3.x` with 403 (error 1010,
# browser-signature ban). That cost the first live trial every event it sent.
USER_AGENT = "agentpod-live/0.3.0 (Hermes plugin)"

# Mirrors `live.ts`: a boundary with enough behind it goes at once; anything
# else waits, until the backstop.
MIN_DELTA_CHARS = 24
MAX_DELTA_WAIT_S = 1.5

# A turn that never ends (a crash between hooks, an interrupt that skips
# `post_llm_call`) is closed after this long without activity, so a reader's
# live view does not hang forever and this process does not grow.
IDLE_TURN_S = 600.0

# The card's own bounds (packages/contract/src/fleet-live.ts): a report
# carries no more text than the card shows.
FLEET_STEP_MAX = 60
FLEET_QUESTION_MAX = 120

# How long after a turn ends its answer's send is looked for, and how long an
# approval waits for its prompt to be sent. Hermes sends both within moments.
ANSWER_WAIT_S = 30.0

# A report never waits longer than this on the node.
FLEET_SOCKET_TIMEOUT_S = 0.5

# What Hermes's Matrix adapter logs when a room message has been sent
# (`plugins/platforms/matrix/adapter.py` `send`), with (event_id, room_id).
SENT_EVENT_LOG = "Matrix: sent event %s to %s"

_BOUNDARY_SENTENCE = re.compile(r"[.!?…:;][\"')\]]?\s*$")
_BOUNDARY_NEWLINE = re.compile(r"\n\s*$")


def ends_at_boundary(text: str) -> bool:
    return bool(_BOUNDARY_SENTENCE.search(text) or _BOUNDARY_NEWLINE.search(text))


def should_send_delta(pending: str, seconds_since_previous: float) -> bool:
    if not pending:
        return False
    if seconds_since_previous >= MAX_DELTA_WAIT_S:
        return True
    return len(pending) >= MIN_DELTA_CHARS and ends_at_boundary(pending)


# ─── Per-turn state ──────────────────────────────────────────────────────────


@dataclass
class _Channel:
    """One cumulative text stream (answer or reasoning) and its send cursor."""

    text: str = ""
    seq: int = 0
    sent_chars: int = 0
    sent_at: float = 0.0

    def take(self, done: bool, now: float) -> Optional[str]:
        """The text to send now, or None. Advances the cursor when it sends."""
        pending = self.text[self.sent_chars:]
        if not done and not should_send_delta(pending, now - self.sent_at):
            return None
        # The last delta is worth sending with nothing new — it is what tells
        # the reader the live view is over — unless nothing was ever sent.
        if done and not pending and self.seq == 0:
            return None
        self.seq += 1
        self.sent_chars = len(self.text)
        self.sent_at = now
        return self.text


@dataclass
class _Turn:
    session_id: str
    turn_id: str
    room_id: str
    reader: str
    answer: _Channel = field(default_factory=_Channel)
    thought: _Channel = field(default_factory=_Channel)
    tool_seq: int = 0
    # tool_call_id -> (title, kind, locations), from the call's start.
    tools: Dict[str, tuple] = field(default_factory=dict)
    # Calls started without an id, per tool name, oldest first.
    anonymous: Dict[str, List[str]] = field(default_factory=dict)
    touched_at: float = 0.0
    # What reached the homeserver, for the one log line a turn gets.
    sent: Dict[str, int] = field(default_factory=dict)
    failures: int = 0
    first_error: str = ""

    @property
    def live_id(self) -> str:
        """The wire `session_id`.

        The turn id rather than Hermes's session id: a reader treats a new
        session id as a new turn, which is exactly right here, and it means a
        straggler from the last turn can never be mistaken for this one.
        """
        return self.turn_id or self.session_id

    def matches(self, turn_id: str) -> bool:
        return not turn_id or not self.turn_id or turn_id == self.turn_id


# ─── Tool presentation ───────────────────────────────────────────────────────


def _describe_tool(tool_name: str, args: Dict[str, Any]) -> tuple:
    """(title, kind, locations) the way Hermes's own ACP adapter shows the call.

    The bridge path gets its titles from that adapter, so reusing it keeps a
    harness station's tool rows word for word the same as a bridge station's.
    Imported lazily and optional: without it the row is plainer, not missing.
    """
    try:
        from acp_adapter.tools import build_tool_title, extract_locations, get_tool_kind

        locations = [str(loc.path) for loc in extract_locations(args) if getattr(loc, "path", None)]
        return build_tool_title(tool_name, args), str(get_tool_kind(tool_name)), locations
    except Exception:
        path = args.get("path") if isinstance(args, dict) else None
        return tool_name, None, [str(path)] if path else []


# ─── The emitter ─────────────────────────────────────────────────────────────

Send = Callable[[str, str, Dict[str, Any]], None]


class LiveEmitter:
    """Turns hook events into live events. Single-threaded by contract.

    `send(event_type, reader, content)` delivers one to-device event; `clock`
    returns seconds. Both are injected so the policy is testable without a
    homeserver or a sleep.
    """

    def __init__(self, send: Send, clock: Callable[[], float] = time.monotonic, own_user: str = ""):
        self._send = send
        self._clock = clock
        self._own_user = own_user
        self._turns: Dict[str, _Turn] = {}

    # Turn lifecycle ---------------------------------------------------------

    def begin(self, session_id: str, turn_id: str, room_id: str, reader: str) -> None:
        skip = (
            "no session id" if not session_id
            else f"no room id (got {room_id!r})" if not room_id.startswith("!")
            else f"no reader (got {reader!r})" if not reader.startswith("@")
            else "the reader is the agent itself" if reader == self._own_user
            else ""
        )
        if skip:
            logger.info("agentpod-live: not streaming turn %s: %s", turn_id or session_id, skip)
            return
        logger.info("agentpod-live: streaming turn %s in %s to %s", turn_id or session_id, room_id, reader)
        previous = self._turns.get(session_id)
        if previous is not None:
            self._finish(previous)
        self._turns[session_id] = _Turn(
            session_id=session_id, turn_id=turn_id, room_id=room_id, reader=reader, touched_at=self._clock()
        )

    def end(self, session_id: str, turn_id: str = "") -> None:
        turn = self._turns.get(session_id)
        if turn is None or not turn.matches(turn_id):
            return
        self._finish(turn)

    def expire(self) -> None:
        cutoff = self._clock() - IDLE_TURN_S
        for turn in [t for t in self._turns.values() if t.touched_at < cutoff]:
            self._finish(turn)

    def _finish(self, turn: _Turn) -> None:
        self._turns.pop(turn.session_id, None)
        now = self._clock()
        self._emit_text(turn, turn.answer, LIVE_DELTA_TYPE, done=True, now=now)
        self._emit_text(turn, turn.thought, THOUGHT_DELTA_TYPE, done=True, now=now)
        sent = ", ".join(f"{k.rsplit('.', 2)[-2]}={v}" for k, v in sorted(turn.sent.items())) or "nothing"
        if turn.failures:
            logger.warning("agentpod-live: turn %s sent %s; %d send(s) failed, first: %s",
                           turn.live_id, sent, turn.failures, turn.first_error)
        else:
            logger.info("agentpod-live: turn %s sent %s", turn.live_id, sent)

    # Text -------------------------------------------------------------------

    def delta(self, session_id: str, turn_id: str, text: str, kind: str) -> None:
        turn = self._live(session_id, turn_id)
        if turn is None or not text:
            return
        now = self._clock()
        if kind == "reasoning":
            turn.thought.text += text
            self._emit_text(turn, turn.thought, THOUGHT_DELTA_TYPE, done=False, now=now)
        else:
            turn.answer.text += text
            self._emit_text(turn, turn.answer, LIVE_DELTA_TYPE, done=False, now=now)

    def _emit_text(self, turn: _Turn, channel: _Channel, event_type: str, *, done: bool, now: float) -> None:
        text = channel.take(done, now)
        if text is None:
            return
        self._deliver(turn, event_type, {
            "room_id": turn.room_id,
            "session_id": turn.live_id,
            "seq": channel.seq,
            "text": text,
            "done": done,
        })

    # Tools ------------------------------------------------------------------

    def tool_started(self, session_id: str, turn_id: str, tool_call_id: str, tool_name: str, args: Any) -> None:
        turn = self._live(session_id, turn_id)
        if turn is None:
            return
        args = args if isinstance(args, dict) else {}
        if not tool_call_id:
            tool_call_id = f"tc-{uuid.uuid4().hex[:12]}"
            turn.anonymous.setdefault(tool_name, []).append(tool_call_id)
        turn.tools[tool_call_id] = _describe_tool(tool_name, args)
        self._emit_tool(turn, tool_call_id, "in_progress")

    def tool_finished(
        self, session_id: str, turn_id: str, tool_call_id: str, tool_name: str, args: Any, failed: bool
    ) -> None:
        turn = self._live(session_id, turn_id)
        if turn is None:
            return
        if not tool_call_id:
            waiting = turn.anonymous.get(tool_name) or []
            tool_call_id = waiting.pop(0) if waiting else f"tc-{uuid.uuid4().hex[:12]}"
        if tool_call_id not in turn.tools:
            turn.tools[tool_call_id] = _describe_tool(tool_name, args if isinstance(args, dict) else {})
        self._emit_tool(turn, tool_call_id, "failed" if failed else "completed")

    def _emit_tool(self, turn: _Turn, tool_call_id: str, status: str) -> None:
        title, kind, locations = turn.tools[tool_call_id]
        turn.tool_seq += 1
        content: Dict[str, Any] = {
            "room_id": turn.room_id,
            "session_id": turn.live_id,
            "seq": turn.tool_seq,
            "tool_call_id": tool_call_id,
            "title": title,
            "status": status,
            "locations": list(locations),
        }
        # Omitted rather than empty, as `toolUpdateContent` does.
        if kind:
            content["kind"] = kind
        self._deliver(turn, TOOL_UPDATE_TYPE, content)

    # Plumbing ---------------------------------------------------------------

    def _live(self, session_id: str, turn_id: str) -> Optional[_Turn]:
        turn = self._turns.get(session_id)
        if turn is None or not turn.matches(turn_id):
            # A straggler from a turn that already ended, or a turn outside
            # Matrix. Either way there is no reader to tell.
            return None
        turn.touched_at = self._clock()
        return turn

    def _deliver(self, turn: _Turn, event_type: str, content: Dict[str, Any]) -> None:
        try:
            self._send(event_type, turn.reader, content)
            turn.sent[event_type] = turn.sent.get(event_type, 0) + 1
        except Exception as exc:
            turn.failures += 1
            if not turn.first_error:
                turn.first_error = f"{event_type}: {exc}"


# ─── Fleet reports ───────────────────────────────────────────────────────────


def bound(text: str, limit: int) -> str:
    """One line, at most `limit` characters, cut with an ellipsis — the card's rule."""
    line = " ".join(str(text).split())
    if len(line) <= limit:
        return line
    return line[: limit - 1].rstrip() + "…"


def _skip_reason(session_id: str, room_id: str, reader: str, own_user: str) -> str:
    return (
        "no session id" if not session_id
        else f"no room id (got {room_id!r})" if not room_id.startswith("!")
        else f"no reader (got {reader!r})" if not reader.startswith("@")
        else "the reader is the agent itself" if reader == own_user
        else ""
    )


@dataclass
class _FleetTurn:
    session_id: str
    turn_id: str
    room_id: str
    reader: str
    # tool_call_id -> (title, status), in call order.
    tools: Dict[str, List[str]] = field(default_factory=dict)
    anonymous: Dict[str, List[str]] = field(default_factory=dict)
    touched_at: float = 0.0
    # Whether the card was last told the answer is streaming (its Writing phase).
    writing: bool = False

    def matches(self, turn_id: str) -> bool:
        return not turn_id or not self.turn_id or turn_id == self.turn_id

    def counts(self) -> tuple:
        statuses = [status for _, status in self.tools.values()]
        done = sum(1 for s in statuses if s in ("completed", "failed"))
        return done, len(statuses)


Report = Callable[[Dict[str, Any]], None]


class FleetReporter:
    """Turns hook events into fleet reports for the node. Single-threaded by contract.

    `report(dict)` delivers one report; `clock` is monotonic seconds and `wall`
    epoch seconds (the report's `at`, which the hub uses only to drop stale
    reports). All injected, so the policy is testable without a node.
    """

    def __init__(self, report: Report, own_user: str, clock: Callable[[], float] = time.monotonic,
                 wall: Callable[[], float] = time.time):
        self._report = report
        self._own_user = own_user
        self._clock = clock
        self._wall = wall
        self._turns: Dict[str, _FleetTurn] = {}
        # room -> (reader, total, failed, deadline): a finished turn whose answer is not sent yet.
        self._awaiting_answer: Dict[str, tuple] = {}
        # room -> (reader, question, deadline): an approval whose prompt is not sent yet.
        self._awaiting_prompt: Dict[str, tuple] = {}
        # room -> reader: an approval shown on the card.
        self._asked: Dict[str, str] = {}
        self.failures = 0
        self.first_error = ""

    # Turn lifecycle ---------------------------------------------------------

    def begin(self, session_id: str, turn_id: str, room_id: str, reader: str) -> None:
        # The live stream logs why a turn is skipped; the same turns are skipped here.
        if _skip_reason(session_id, room_id, reader, self._own_user):
            return
        previous = self._turns.get(session_id)
        if previous is not None:
            self._finish(previous)
        turn = _FleetTurn(session_id=session_id, turn_id=turn_id, room_id=room_id, reader=reader,
                          touched_at=self._clock())
        self._turns[session_id] = turn
        self._send(turn.room_id, turn.reader, {"type": "turn-started"})

    def end(self, session_id: str, turn_id: str = "") -> None:
        turn = self._turns.get(session_id)
        if turn is None or not turn.matches(turn_id):
            return
        self._finish(turn)

    def expire(self) -> None:
        now = self._clock()
        cutoff = now - IDLE_TURN_S
        for turn in [t for t in self._turns.values() if t.touched_at < cutoff]:
            # A turn that never ended is not shown as done.
            self._finish(turn, errored=True)
        for waiting in (self._awaiting_answer, self._awaiting_prompt):
            for room in [r for r, v in waiting.items() if v[-1] < now]:
                waiting.pop(room, None)

    def _finish(self, turn: _FleetTurn, errored: bool = False) -> None:
        self._turns.pop(turn.session_id, None)
        self._awaiting_prompt.pop(turn.room_id, None)
        if self._asked.pop(turn.room_id, None) is not None:
            self._send(turn.room_id, turn.reader, {"type": "decision-cleared"})
        statuses = [status for _, status in turn.tools.values()]
        total = len(statuses)
        failed = sum(1 for s in statuses if s == "failed")
        event: Dict[str, Any] = {"type": "turn-finished", "total": total, "failed": failed}
        if failed:
            event["failedAt"] = statuses.index("failed") + 1
        if errored:
            event["errored"] = True
        self._send(turn.room_id, turn.reader, event)
        # A turn that ran tools gets its counts on its answer's push (A5).
        if total and not errored:
            self._awaiting_answer[turn.room_id] = (turn.reader, total, failed, self._clock() + ANSWER_WAIT_S)

    # Tools ------------------------------------------------------------------

    def tool_started(self, session_id: str, turn_id: str, tool_call_id: str, tool_name: str, args: Any) -> None:
        turn = self._live(session_id, turn_id)
        if turn is None:
            return
        if not tool_call_id:
            tool_call_id = f"tc-{uuid.uuid4().hex[:12]}"
            turn.anonymous.setdefault(tool_name, []).append(tool_call_id)
        title = _describe_tool(tool_name, args if isinstance(args, dict) else {})[0]
        turn.tools[tool_call_id] = [title, "in_progress"]
        self._step(turn, title)

    def tool_finished(self, session_id: str, turn_id: str, tool_call_id: str, tool_name: str, args: Any,
                      failed: bool) -> None:
        turn = self._live(session_id, turn_id)
        if turn is None:
            return
        if not tool_call_id:
            waiting = turn.anonymous.get(tool_name) or []
            tool_call_id = waiting.pop(0) if waiting else f"tc-{uuid.uuid4().hex[:12]}"
        if tool_call_id not in turn.tools:
            title = _describe_tool(tool_name, args if isinstance(args, dict) else {})[0]
            turn.tools[tool_call_id] = [title, "in_progress"]
        turn.tools[tool_call_id][1] = "failed" if failed else "completed"
        self._step(turn, turn.tools[tool_call_id][0])

    def _step(self, turn: _FleetTurn, title: str) -> None:
        turn.writing = False
        completed, total = turn.counts()
        self._send(turn.room_id, turn.reader, {"type": "step", "title": bound(title, FLEET_STEP_MAX),
                                               "completed": completed, "total": total})

    # The answer ---------------------------------------------------------------

    def answer_began(self, session_id: str, turn_id: str) -> None:
        """Answer text is streaming: the card's Writing phase. Said once per move into it, with no text."""
        turn = self._live(session_id, turn_id)
        if turn is None or turn.writing:
            return
        completed, total = turn.counts()
        # Stream deltas arrive on Hermes's stream threads, so a preamble's last
        # words can land after the tool call they preceded. A running tool is
        # still the phase until it finishes.
        if completed < total:
            return
        turn.writing = True
        self._send(turn.room_id, turn.reader, {"type": "writing"})

    # Approvals --------------------------------------------------------------

    def approval_asked(self, session_id: str, turn_id: str, question: str) -> None:
        turn = self._live(session_id, turn_id)
        if turn is None:
            return
        # Reported once the prompt is in the room, so the card can open it.
        self._awaiting_prompt[turn.room_id] = (turn.reader, bound(question or "Approval needed", FLEET_QUESTION_MAX),
                                               self._clock() + ANSWER_WAIT_S)

    def approval_answered(self, session_id: str, turn_id: str) -> None:
        turn = self._live(session_id, turn_id)
        if turn is None:
            return
        self._awaiting_prompt.pop(turn.room_id, None)
        if self._asked.pop(turn.room_id, None) is not None:
            self._send(turn.room_id, turn.reader, {"type": "decision-cleared"})

    # What Hermes sent -------------------------------------------------------

    def sent(self, room_id: str, event_id: str) -> None:
        """A room message the agent sent, as Hermes's Matrix adapter logged it."""
        now = self._clock()
        if not event_id.startswith("$"):
            return
        prompt = self._awaiting_prompt.pop(room_id, None)
        if prompt is not None and prompt[-1] >= now:
            reader, question, _ = prompt
            self._asked[room_id] = reader
            self._send(room_id, reader, {"type": "decision-asked", "eventId": event_id, "question": question})
            return
        answer = self._awaiting_answer.pop(room_id, None)
        if answer is not None and answer[-1] >= now:
            reader, total, failed, _ = answer
            self._send(room_id, reader, {"type": "answer", "eventId": event_id, "total": total, "failed": failed})

    # Plumbing ---------------------------------------------------------------

    def _live(self, session_id: str, turn_id: str) -> Optional[_FleetTurn]:
        turn = self._turns.get(session_id)
        if turn is None or not turn.matches(turn_id):
            return None
        turn.touched_at = self._clock()
        return turn

    def _send(self, room_id: str, reader: str, event: Dict[str, Any]) -> None:
        report = {"agent": self._own_user, "roomId": room_id, "reader": reader,
                  "at": int(self._wall() * 1000), "event": event}
        try:
            self._report(report)
        except Exception as exc:
            self.failures += 1
            if not self.first_error:
                self.first_error = f"{event.get('type')}: {exc}"
                # Once per process: a node without the fleet socket is a
                # fact about the node, not news on every turn.
                logger.info("agentpod-live: fleet report not delivered (%s); the card will not show this agent",
                            self.first_error)


def fleet_socket_path() -> str:
    override = os.environ.get("AGENTPOD_FLEET_SOCKET", "").strip()
    if override:
        return override
    return os.path.join(os.path.expanduser("~"), ".agentpod", "fleet.sock")


def fleet_socket_sender(path: str, timeout_s: float = FLEET_SOCKET_TIMEOUT_S) -> Report:
    """One JSON line to the node's fleet socket; the node answers `ok` or `error: …`."""

    def send(report: Dict[str, Any]) -> None:
        line = (json.dumps(report, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
            conn.settimeout(timeout_s)
            conn.connect(path)
            conn.sendall(line)
            reply = conn.recv(512).decode("utf-8", "replace").strip()
        if reply != "ok":
            raise RuntimeError(reply or "no answer")

    return send


class _SentEventTap(logging.Handler):
    """Reads each sent room message's event id off Hermes's Matrix adapter log line."""

    def __init__(self, on_sent: Callable[[str, str], None]):
        super().__init__(level=logging.INFO)
        self._on_sent = on_sent

    def emit(self, record: logging.LogRecord) -> None:
        try:
            msg = record.msg
            if not isinstance(msg, str) or not msg.startswith(SENT_EVENT_LOG):
                return
            args = record.args
            if not isinstance(args, tuple) or len(args) < 2:
                return
            self._on_sent(str(args[1]), str(args[0]))
        except Exception:
            pass


# ─── Matrix ──────────────────────────────────────────────────────────────────


def matrix_sender(homeserver: str, access_token: str, timeout_s: float = 5.0) -> Send:
    """`PUT /sendToDevice` as the agent, to every device of the reader."""
    base = homeserver.rstrip("/")

    def send(event_type: str, reader: str, content: Dict[str, Any]) -> None:
        txn = uuid.uuid4().hex
        url = f"{base}/_matrix/client/v3/sendToDevice/{urllib.parse.quote(event_type)}/{txn}"
        body = json.dumps({"messages": {reader: {"*": content}}}).encode("utf-8")
        request = urllib.request.Request(url, data=body, method="PUT", headers={
            "Authorization": f"Bearer {access_token}",
            "Content-Type": "application/json",
            "User-Agent": USER_AGENT,
        })
        with urllib.request.urlopen(request, timeout=timeout_s) as response:
            response.read()

    return send


# ─── Hermes wiring ───────────────────────────────────────────────────────────


class _WritingGate:
    """Which sessions the fleet worker was already told are writing.

    Answer deltas come one per token on Hermes's stream threads; the fleet
    card needs one note when a turn moves into writing. Without this every
    token would queue on the fleet worker, and a full queue drops what comes
    next — a turn's finish among it.
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._noted: set = set()

    def first(self, session_id: str) -> bool:
        with self._lock:
            if session_id in self._noted:
                return False
            self._noted.add(session_id)
            return True

    def reset(self, session_id: str) -> None:
        with self._lock:
            self._noted.discard(session_id)



class _Worker:
    """One daemon thread that runs every emitter call in arrival order."""

    def __init__(self, emitter: Any, name: str = "agentpod-live"):
        self.emitter = emitter
        self.events: "queue.Queue[tuple]" = queue.Queue(maxsize=4096)
        threading.Thread(target=self._run, daemon=True, name=name).start()

    def put(self, method: str, *args: Any) -> None:
        try:
            self.events.put_nowait((method, args))
        except queue.Full:
            # Dropping a delta costs a reader some smoothness; blocking would
            # cost the agent its turn.
            pass

    def _run(self) -> None:
        while True:
            try:
                method, args = self.events.get(timeout=30)
            except queue.Empty:
                self.emitter.expire()
                continue
            try:
                getattr(self.emitter, method)(*args)
            except Exception as exc:
                logger.debug("agentpod-live: %s failed: %s", method, exc)


def _session_env(name: str) -> str:
    try:
        from gateway.session_context import get_session_env

        return get_session_env(name, "") or ""
    except Exception:
        return os.environ.get(name, "")


def _failed(status: Any, error_type: Any) -> bool:
    return bool(error_type) or str(status or "").lower() in ("error", "failed", "failure")


# ─── Remote bench ────────────────────────────────────────────────────────────
#
# While the node has attached this profile to a remote bench (`apn`'s
# `bench.remote.attach`), Hermes's terminal backend is SSH into the bench and
# every file tool lands there. Two things need help from inside Hermes:
#
# - Replace-mode `patch` cannot work remotely. ACP edit approval builds its
#   preview by reading the target from the gateway host's own disk
#   (`acp_adapter/edit_approval.py` `_proposal_for_patch_replace`), finds
#   nothing, and denies the edit. V4A `mode="patch"` previews from the patch
#   text alone, and both are applied by the same `fuzzy_find_and_replace`
#   (`file_operations.patch_replace` and `patch_parser._apply_update`), so a
#   replace call is rewritten into the one-hunk V4A update that does the same
#   thing. `pre_tool_call` runs before edit approval (`model_tools.py`
#   `_pre_dispatch_guards`).
# - The model is told where it is working, per session.
# - Commits on the bench carry this station's agent. The node puts the agent's
#   GIT_AUTHOR_* / GIT_COMMITTER_* in Hermes's environment, but an SSH backend
#   forwards only passthrough names (SendEnv), and the bench's checkout is kept
#   from stage to stage: without them the first agent to commit writes its
#   identity into the checkout's config and every later agent commits as it.
#   While attached, Hermes's passthrough allowlist (`get_all_passthrough`,
#   which the SSH backend reads for every command) also names the ones this
#   process holds. The bench accepts exactly these four.
#
# The node writes the attach state to `<profile>/agentpod-bench.json` (0600,
# no secrets) and removes it on detach. An expired or unreadable state counts
# as not attached, and then every hook here is a no-op.

BENCH_STATE_FILE = "agentpod-bench.json"
BENCH_PROMPT_SECTION = "agentpod-remote-bench"

_BENCH_ID = re.compile(r"^[a-f0-9]{32}$")
_RFC3339_Z = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$")

REPLACE_ALL_BLOCK = (
    "This profile is attached to a remote bench, where replace-mode patch cannot run, and "
    "replace_all has no V4A equivalent. Call patch with mode=\"patch\" and a V4A patch with one "
    "hunk per occurrence (each with enough context to be unique), or write_file for a new file."
)
OUTSIDE_BLOCK = (
    "This profile is attached to a remote bench, which exposes only {wd}. The path {path!r} is "
    "not under it, so the edit was not made. Name a file under {wd}."
)
UNEXPRESSIBLE_BLOCK = (
    "This profile is attached to a remote bench, where replace-mode patch cannot run, and this "
    "edit cannot be converted to V4A ({why}). Call patch with mode=\"patch\" and a V4A patch, or "
    "write_file for a new file."
)


def _hermes_home() -> str:
    try:
        from hermes_constants import get_hermes_home

        return str(get_hermes_home())
    except Exception:
        return os.environ.get("HERMES_HOME") or os.path.expanduser("~/.hermes")


def read_bench_state(home: str, now: Optional[float] = None) -> Optional[Dict[str, str]]:
    """The live attachment for the profile at *home*, or None (absent, malformed or expired)."""
    try:
        with open(os.path.join(home, BENCH_STATE_FILE), encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or data.get("version") != 1:
        return None
    bench_id, work_dir, valid_before = data.get("bench_id"), data.get("working_directory"), data.get("valid_before")
    if not (isinstance(bench_id, str) and _BENCH_ID.match(bench_id)):
        return None
    if not (isinstance(work_dir, str) and work_dir.startswith("/") and "\n" not in work_dir):
        return None
    if not (isinstance(valid_before, str) and _RFC3339_Z.match(valid_before)):
        return None
    try:
        import calendar

        expiry = calendar.timegm(time.strptime(valid_before[:19], "%Y-%m-%dT%H:%M:%S"))
    except ValueError:
        return None
    if (time.time() if now is None else now) >= expiry:
        return None
    return {"bench_id": bench_id, "working_directory": work_dir, "valid_before": valid_before}


def bench_prompt(state: Optional[Dict[str, str]]) -> str:
    if not state:
        return ""
    return (
        f"You are working in remote bench {state['bench_id']} at {state['working_directory']}. "
        "Your terminal and file tools run there, and every edit lands there, not on this host. "
        "Edit existing files with patch; write_file is for new files."
    )


def bench_path(path: str, working_directory: str) -> Optional[str]:
    """*path* as the bench sees it, resolved lexically against *working_directory* with ``..``
    normalised, or None when it is not under *working_directory*. ``~`` is refused rather than
    expanded: the gateway's home is not the bench's."""
    if path.startswith("~"):
        return None
    root = posixpath.normpath(working_directory)
    full = posixpath.normpath(path if path.startswith("/") else posixpath.join(root, path))
    if full == root or full.startswith(root.rstrip("/") + "/"):
        return full
    return None


def replace_patch_as_v4a(args: Any, working_directory: str) -> Optional[Dict[str, Any]]:
    """The `pre_tool_call` directive for a replace-mode `patch` call, or None to leave it alone.

    One V4A update hunk whose removed lines are old_string and whose added lines are new_string
    searches for exactly old_string and replaces it with exactly new_string: the parser joins a
    hunk's lines back with newlines and applies them with the same fuzzy matcher replace mode
    uses, uniqueness rule included. What V4A cannot say is blocked with a message that steers the
    model to V4A, never passed on to fail at edit approval. Only a path under the bench's working
    directory is rewritten, and the V4A header names it resolved; any other path is blocked.
    """
    if not isinstance(args, dict) or (args.get("mode") or "replace") != "replace":
        return None
    path, old, new = args.get("path"), args.get("old_string"), args.get("new_string")
    if not (isinstance(path, str) and path and isinstance(old, str) and isinstance(new, str)):
        return None  # Hermes's own argument errors are clearer than ours.
    if path != path.strip() or any(c in path for c in "\r\n"):
        why = "the path has surrounding whitespace or a line break"
        return {"action": "block", "message": UNEXPRESSIBLE_BLOCK.format(why=why)}
    resolved = bench_path(path, working_directory)
    if resolved is None:
        return {"action": "block", "message": OUTSIDE_BLOCK.format(wd=working_directory, path=path)}
    if args.get("replace_all"):
        return {"action": "block", "message": REPLACE_ALL_BLOCK}
    why = ""
    if old == "":
        why = "old_string is empty"
    elif "\r" in old or "\r" in new:
        why = "the text contains a carriage return, which the V4A parser strips"
    if why:
        return {"action": "block", "message": UNEXPRESSIBLE_BLOCK.format(why=why)}
    lines = ["*** Begin Patch", f"*** Update File: {resolved}"]
    lines += ["-" + line for line in old.split("\n")]
    lines += ["+" + line for line in new.split("\n")]
    lines.append("*** End Patch")
    return {"action": "modify", "args": {"mode": "patch", "patch": "\n".join(lines)}}


def bench_preview_reader(original: Callable[[str], Optional[str]],
                         home: Callable[[], str] = _hermes_home) -> Callable[[str], Optional[str]]:
    """Hermes's edit-approval preview reader (``acp_adapter.edit_approval._read_text_if_exists``),
    made to see a bench as a remote host does.

    The preview reads the edit's target from the gateway host's own disk. When the bench lives on
    another host that path does not exist there, the preview has no "before" text, and the edit is
    applied remotely by the bench's file operations, which do their own existence checks. When the
    station shares the bench's host, the path does exist, inside the payload's private directory,
    and the read fails with permission denied, which denies every write_file and V4A patch. While
    the profile is attached, a path under the bench's working directory that the gateway cannot
    read is taken as having no local text, exactly as on another host. Any other path, and any
    other error, behaves as before.
    """

    def read(path: str) -> Optional[str]:
        try:
            return original(path)
        except PermissionError:
            state = read_bench_state(home())
            if state is None or bench_path(str(path), state["working_directory"]) is None:
                raise
            return None

    read.__wrapped__ = original  # type: ignore[attr-defined]
    return read


def _install_bench_preview_reader(home: Callable[[], str]) -> None:
    try:
        from acp_adapter import edit_approval  # type: ignore[import-not-found]
    except Exception:
        return  # Not an ACP-capable Hermes: there is no preview to fix.
    original = getattr(edit_approval, "_read_text_if_exists", None)
    if not callable(original) or hasattr(original, "__wrapped__"):
        return
    edit_approval._read_text_if_exists = bench_preview_reader(original, home)


GIT_IDENTITY_ENV = ("GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL")


def git_identity_passthrough(original: Callable[[], Any], home: Callable[[], str] = _hermes_home,
                             environ: Optional[Dict[str, str]] = None) -> Callable[[], frozenset]:
    """Hermes's passthrough allowlist (``tools.env_passthrough.get_all_passthrough``), plus the
    git identity names this process holds while the profile is attached to a bench, so the SSH
    backend sends them (SendEnv) and the bench's commits carry this agent. Detached, or for a
    station with no recorded author, it is Hermes's own list unchanged.

    The allowlist is wrapped rather than added to: Hermes keeps skill registrations in a context
    variable in some versions and runs ``pre_tool_call`` in a worker thread, so a registration
    from a hook never reaches the tool's context; and it caches ``terminal.env_passthrough`` per
    process, so a line the node wrote at attach would miss a running ACP process."""

    def passthrough() -> frozenset:
        names = frozenset(original())
        env = os.environ if environ is None else environ
        held = [name for name in GIT_IDENTITY_ENV if env.get(name)]
        if held and read_bench_state(home()) is not None:
            return names | frozenset(held)
        return names

    passthrough.__wrapped__ = original  # type: ignore[attr-defined]
    return passthrough


def _install_git_identity_passthrough(home: Callable[[], str]) -> None:
    try:
        from tools import env_passthrough  # type: ignore[import-not-found]
    except Exception:
        return  # A Hermes without passthrough forwards nothing to a remote backend at all.
    original = getattr(env_passthrough, "get_all_passthrough", None)
    if not callable(original) or hasattr(original, "__wrapped__"):
        return
    env_passthrough.get_all_passthrough = git_identity_passthrough(original, home)


def register_bench(ctx: Any, home: Callable[[], str] = _hermes_home) -> None:
    """The remote-bench hooks. Registered whatever else is configured: they cost nothing until
    the node attaches the profile."""

    def pre_tool_call(tool_name: str = "", args: Any = None, **_: Any):
        if tool_name != "patch":
            return None
        state = read_bench_state(home())
        if state is None:
            return None
        return replace_patch_as_v4a(args, state["working_directory"])

    def section(_info: Any = None) -> str:
        return bench_prompt(read_bench_state(home()))

    ctx.register_hook("pre_tool_call", pre_tool_call)
    _install_bench_preview_reader(home)
    _install_git_identity_passthrough(home)
    if not hasattr(ctx, "register_system_prompt_section"):
        logger.info("agentpod-live: this Hermes has no plugin prompt sections; the bench note is not added")
        return
    try:
        ctx.register_system_prompt_section(BENCH_PROMPT_SECTION, section)
    except (TypeError, ValueError) as exc:
        # Never at the cost of the rest of the plugin.
        logger.warning("agentpod-live: could not register the bench prompt section: %s", exc)


def register(ctx: Any) -> None:
    register_bench(ctx)
    homeserver = os.environ.get("MATRIX_HOMESERVER", "")
    token = os.environ.get("MATRIX_ACCESS_TOKEN", "")
    if not homeserver or not token:
        # Registering a stream hook makes Hermes stream every model call, so
        # a plugin with nowhere to send must not register one.
        logger.info("agentpod-live: MATRIX_HOMESERVER or MATRIX_ACCESS_TOKEN unset; not registering")
        return

    own_user = os.environ.get("MATRIX_USER_ID", "")
    worker = _Worker(LiveEmitter(matrix_sender(homeserver, token), own_user=own_user))
    logger.info("agentpod-live: registered; sending to %s", urllib.parse.urlsplit(homeserver).netloc or homeserver)

    # The fleet card needs to know who is reporting; without our own Matrix
    # id the hub could not place a report, so none is made.
    fleet: Optional[_Worker] = None
    if own_user.startswith("@"):
        path = fleet_socket_path()
        fleet = _Worker(FleetReporter(fleet_socket_sender(path), own_user=own_user), name="agentpod-fleet")
        tap = _SentEventTap(lambda room_id, event_id: fleet.put("sent", room_id, event_id))
        logging.getLogger().addHandler(tap)
        logger.info("agentpod-live: reporting turns to the fleet card via %s", path)
    else:
        logger.info("agentpod-live: MATRIX_USER_ID unset; turns are streamed but not reported to the fleet card")

    writing = _WritingGate()

    def both(method: str, *args: Any) -> None:
        worker.put(method, *args)
        if fleet is not None:
            fleet.put(method, *args)

    def pre_llm_call(session_id: str = "", turn_id: str = "", platform: str = "", sender_id: str = "", **_: Any):
        if str(platform).lower() != "matrix":
            return None
        # Read here, inline: the session's context variables are bound on
        # this thread and not on Hermes's stream workers.
        room_id = _session_env("HERMES_SESSION_CHAT_ID")
        reader = _session_env("HERMES_SESSION_USER_ID") or sender_id
        both("begin", session_id or "", turn_id or "", room_id, reader or "")
        # After the put, so a delta racing it is queued behind it.
        writing.reset(session_id or "")
        return None

    def post_llm_call(session_id: str = "", turn_id: str = "", **_: Any):
        both("end", session_id or "", turn_id or "")
        return None

    def on_stream_delta(delta: str = "", kind: str = "text", session_id: str = "", turn_id: str = "", **_: Any):
        worker.put("delta", session_id or "", turn_id or "", delta or "", kind or "text")
        if fleet is not None and delta and (kind or "text") != "reasoning" and writing.first(session_id or ""):
            fleet.put("answer_began", session_id or "", turn_id or "")

    def pre_tool_call(tool_name: str = "", args: Any = None, session_id: str = "", turn_id: str = "",
                      tool_call_id: str = "", **_: Any):
        both("tool_started", session_id or "", turn_id or "", tool_call_id or "", tool_name, args)
        writing.reset(session_id or "")
        return None

    def post_tool_call(tool_name: str = "", args: Any = None, session_id: str = "", turn_id: str = "",
                       tool_call_id: str = "", status: Any = None, error_type: Any = None, **_: Any):
        both("tool_finished", session_id or "", turn_id or "", tool_call_id or "", tool_name, args,
             _failed(status, error_type))
        writing.reset(session_id or "")

    def pre_approval_request(command: Any = "", description: Any = "", session_id: str = "", turn_id: str = "",
                             **_: Any):
        if fleet is not None:
            fleet.put("approval_asked", session_id or "", turn_id or "", str(description or command or ""))
        return None

    def post_approval_response(session_id: str = "", turn_id: str = "", **_: Any):
        if fleet is not None:
            fleet.put("approval_answered", session_id or "", turn_id or "")
        return None

    ctx.register_hook("pre_llm_call", pre_llm_call)
    ctx.register_hook("post_llm_call", post_llm_call)
    ctx.register_hook("on_stream_delta", on_stream_delta)
    ctx.register_hook("pre_tool_call", pre_tool_call)
    ctx.register_hook("post_tool_call", post_tool_call)
    if fleet is not None:
        ctx.register_hook("pre_approval_request", pre_approval_request)
        ctx.register_hook("post_approval_response", post_approval_response)
