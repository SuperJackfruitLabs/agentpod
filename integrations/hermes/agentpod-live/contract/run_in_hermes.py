"""Contract test: the plugin, loaded by a real Hermes, streams a real turn.

Run with the Python of a Hermes checkout (`pip install -e 'hermes-agent[acp]'`):

    python contract/run_in_hermes.py

The unit tests pin the plugin's own policy. This pins the part the plugin does
not own: Hermes's plugin discovery, hook names and payloads, stream-hook
dispatch, session context and the ACP tool-title helper. Everything a Hermes
upgrade could break without the plugin changing.

Nothing is faked on the Hermes side. A local server stands in for the model,
streaming reasoning, a tool call and an answer; another stands in for the
Matrix homeserver and records every `sendToDevice`. The turn runs through
`AIAgent.run_conversation`, the same entry point the gateway uses.

A third stands in for the node's fleet socket and records each fleet report,
and the test pins the two things the fleet reports lean on that no hook
covers: the Matrix adapter's "sent event" log line (the answer's event id)
and the approval hooks' session and turn ids.

Exit status 0 means the contract holds; anything else prints what broke.
"""

from __future__ import annotations

import json
import os
import pathlib
import shutil
import socket
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PLUGIN_DIR = pathlib.Path(__file__).resolve().parent.parent
ROOM = "!contract:hs.test"
READER = "@reader:hs.test"
AGENT = "@agent_contract:hs.test"
MODEL = "contract/model"

REASONING = "The user wants a plan. I should record it as a todo first."
ANSWER_PARTS = ["Here is the plan. ", "First, we write the tests. ", "Then, we ship it to one agent."]


# ─── Fake model: an OpenAI-compatible chat endpoint ──────────────────────────


def _chunk(delta: dict, finish: str | None = None) -> bytes:
    body = {
        "id": "chatcmpl-contract",
        "object": "chat.completion.chunk",
        "created": int(time.time()),
        "model": MODEL,
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
    }
    return f"data: {json.dumps(body)}\n\n".encode()


class ModelHandler(BaseHTTPRequestHandler):
    requests: list = []
    tool: str = ""
    # None: the streaming turn. A dict: call exactly this tool with these args.
    forced: dict | None = None

    def log_message(self, *_):
        pass

    def do_GET(self):
        if self.path.rstrip("/").endswith("/models"):
            self._json({"object": "list", "data": [{"id": MODEL, "object": "model"}]})
        else:
            self._json({}, status=404)

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        ModelHandler.requests.append(body)
        messages = body.get("messages") or []
        after_tool = any(m.get("role") == "tool" for m in messages)

        if not body.get("stream"):
            # Auxiliary calls (titles, summaries) are not part of the turn.
            self._json({
                "id": "chatcmpl-aux", "object": "chat.completion", "created": int(time.time()), "model": MODEL,
                "choices": [{"index": 0, "finish_reason": "stop",
                             "message": {"role": "assistant", "content": "ok"}}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            })
            return

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        if not after_tool:
            for word in REASONING.split(" "):
                self._send(_chunk({"role": "assistant", "reasoning_content": word + " "}))
            if ModelHandler.forced is not None:
                name, args = ModelHandler.forced["name"], ModelHandler.forced["args"]
            else:
                name, args = _pick_tool(body.get("tools") or [])
            ModelHandler.tool = name
            self._send(_chunk({"tool_calls": [{
                "index": 0, "id": "call_contract_1", "type": "function",
                "function": {"name": name, "arguments": json.dumps(args)},
            }]}))
            self._send(_chunk({}, finish="tool_calls"))
        else:
            for part in ANSWER_PARTS:
                self._send(_chunk({"role": "assistant", "content": part}))
                time.sleep(0.05)
            self._send(_chunk({}, finish="stop"))
        self._send(b"data: [DONE]\n\n")

    def _send(self, data: bytes):
        self.wfile.write(data)
        self.wfile.flush()

    def _json(self, obj, status=200):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


NOTE_PATH = ""  # set in main(): a real file for read_file to open


def _pick_tool(tools: list) -> tuple:
    """The tool to call, chosen from what Hermes offered rather than by name.

    Hermes renames tools (`todo` became `todo_list`); a hard-coded name would
    make this test fail on a rename that does not affect the plugin at all.
    `read_file` is preferred because it exercises kind and locations.
    """
    names = [t.get("function", {}).get("name") for t in tools if t.get("function")]
    if "read_file" in names:
        return "read_file", {"path": NOTE_PATH}
    if not names:
        raise RuntimeError("Hermes offered the model no tools")
    return names[0], {}


# ─── Fake homeserver: records sendToDevice ───────────────────────────────────


class MatrixHandler(BaseHTTPRequestHandler):
    sent: list = []

    def log_message(self, *_):
        pass

    def do_PUT(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        parts = self.path.split("/")
        if "sendToDevice" in parts:
            event_type = parts[parts.index("sendToDevice") + 1]
            MatrixHandler.sent.append({
                "type": event_type,
                "auth": self.headers.get("Authorization"),
                "agent": self.headers.get("User-Agent") or "",
                "messages": body.get("messages"),
            })
        data = b"{}"
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


# ─── Fake node: records fleet reports ────────────────────────────────────────


class FleetNode:
    def __init__(self):
        # Short: a Unix socket path must fit sun_path (104 bytes on macOS).
        self.dir = tempfile.mkdtemp(prefix="apf", dir="/tmp")
        self.path = os.path.join(self.dir, "fleet.sock")
        self.reports: list = []
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.bind(self.path)
        self.sock.listen(16)
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            with conn:
                data = b""
                while not data.endswith(b"\n"):
                    chunk = conn.recv(4096)
                    if not chunk:
                        break
                    data += chunk
                try:
                    self.reports.append(json.loads(data))
                except ValueError:
                    self.reports.append({"unparsed": data.decode("utf-8", "replace")})
                conn.sendall(b"ok\n")

    def close(self):
        self.sock.close()
        shutil.rmtree(self.dir, ignore_errors=True)


def _serve(handler) -> ThreadingHTTPServer:
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


# ─── The turn ────────────────────────────────────────────────────────────────


def main() -> int:
    model = _serve(ModelHandler)
    matrix = _serve(MatrixHandler)
    node = FleetNode()

    home = pathlib.Path(tempfile.mkdtemp(prefix="agentpod-live-contract-"))
    shutil.copytree(PLUGIN_DIR, home / "plugins" / "agentpod-live",
                    ignore=shutil.ignore_patterns("contract", "test_*", "__pycache__", "*.md"))
    (home / "config.yaml").write_text(
        "plugins:\n"
        "  enabled: [agentpod-live]\n"
        "  stream_reasoning_deltas: true\n"
    )

    global NOTE_PATH
    note = home / "note.md"
    note.write_text("the plan\n")
    NOTE_PATH = str(note)

    # Before any Hermes import: its home and the plugin's credentials are read
    # from the environment.
    os.environ.update({
        "HERMES_HOME": str(home),
        "MATRIX_HOMESERVER": f"http://127.0.0.1:{matrix.server_port}",
        "MATRIX_ACCESS_TOKEN": "contract-token",
        "MATRIX_USER_ID": AGENT,
        "OPENAI_API_KEY": "contract-key",
        "AGENTPOD_FLEET_SOCKET": node.path,
    })

    from hermes_cli.plugins import discover_plugins, get_plugin_manager
    from gateway.session_context import clear_session_vars, set_session_vars
    from run_agent import AIAgent

    discover_plugins(force=True)
    manager = get_plugin_manager()
    loaded = _loaded_plugins(manager)
    failures: list[str] = []
    if "agentpod-live" not in loaded:
        failures.append(f"Hermes did not load the plugin (loaded: {sorted(loaded)})")
        return _report(failures, home)

    agent = AIAgent(
        base_url=f"http://127.0.0.1:{model.server_port}/v1",
        api_key="contract-key",
        provider="custom",
        model=MODEL,
        quiet_mode=True,
        skip_context_files=True,
        skip_memory=True,
        enabled_toolsets=["file"],
        platform="matrix",
        user_id=READER,
        session_id="contract-session",
    )

    tokens = set_session_vars(platform="matrix", chat_id=ROOM, user_id=READER, session_id="contract-session")
    try:
        agent.run_conversation("Make a plan and tell me.")
    finally:
        clear_session_vars(tokens)

    # Hooks are asynchronous by design; give the plugin's sender a moment.
    _wait(lambda: _done_seen(MatrixHandler.sent), timeout=10)
    _wait(lambda: any(r.get("event", {}).get("type") == "turn-finished" for r in node.reports), timeout=10)
    time.sleep(0.3)

    failures += _check(MatrixHandler.sent)
    failures += _check_fleet(node.reports)
    failures += _check_what_no_hook_covers()
    print(f"fleet reports: {[r.get('event', {}).get('type') for r in node.reports]}")
    node.close()
    failures += _check_bench(home, model, AIAgent)
    return _report(failures, home)


def _loaded_plugins(manager) -> set:
    names = set()
    for attr in ("_plugins", "plugins", "loaded"):
        value = getattr(manager, attr, None)
        if isinstance(value, dict):
            for key, plugin in value.items():
                if getattr(plugin, "enabled", True) and not getattr(plugin, "error", None):
                    names.add(key)
    return names


def _done_seen(sent) -> bool:
    return any(e["type"] == "dev.agentpod.stream.delta" and _content(e).get("done") for e in sent)


def _content(event) -> dict:
    return (event.get("messages") or {}).get(READER, {}).get("*", {})


def _wait(predicate, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline and not predicate():
        time.sleep(0.05)


# ─── The contract ────────────────────────────────────────────────────────────


def _check(sent: list) -> list[str]:
    failures = []

    def expect(cond, message):
        if not cond:
            failures.append(message)

    expect(sent, "no sendToDevice reached the homeserver")
    for e in sent:
        expect(e["auth"] == "Bearer contract-token", f"{e['type']} was not sent with the agent's token")
        expect(not e["agent"].startswith("Python-urllib"),
               f"{e['type']} sent urllib's default User-Agent, which Cloudflare answers with 403")
        expect(list((e.get("messages") or {}).keys()) == [READER], f"{e['type']} was not addressed to the reader")
        expect(list((e.get("messages") or {}).get(READER, {}).keys()) == ["*"], f"{e['type']} did not target all devices")

    by_type: dict[str, list[dict]] = {}
    for e in sent:
        by_type.setdefault(e["type"], []).append(_content(e))

    answers = by_type.get("dev.agentpod.stream.delta", [])
    thoughts = by_type.get("dev.agentpod.thought.delta", [])
    tools = by_type.get("dev.agentpod.tool.update", [])

    # The answer: cumulative, ordered, finished.
    expect(len(answers) >= 2, f"expected the answer to stream in more than one delta, got {len(answers)}")
    if answers:
        seqs = [a.get("seq") for a in answers]
        expect(seqs == sorted(seqs) and len(set(seqs)) == len(seqs), f"answer seq not strictly increasing: {seqs}")
        expect(answers[-1].get("done") is True, "the last answer delta is not done")
        expect(all(not a.get("done") for a in answers[:-1]), "a non-final answer delta says done")
        final = answers[-1].get("text", "")
        expect("".join(ANSWER_PARTS).strip() in final, f"final answer text is incomplete: {final!r}")
        texts = [a.get("text", "") for a in answers]
        expect(all(texts[i + 1].startswith(texts[i]) for i in range(len(texts) - 1)),
               "answer text is not cumulative")
        ids = {a.get("session_id") for a in answers}
        expect(len(ids) == 1 and "" not in ids and None not in ids, f"answer session_id unstable or empty: {ids}")
        expect(all(a.get("room_id") == ROOM for a in answers), "answer delta has the wrong room")
        expect("record it as" not in final, "reasoning leaked into the answer")

    # Reasoning: its own channel, finished.
    expect(ModelHandler.tool, "the model was never asked to call a tool")
    expect(thoughts, "no reasoning reached the thought channel (stream_reasoning_deltas / kind)")
    if thoughts:
        expect(thoughts[-1].get("done") is True, "the last thought delta is not done")
        expect("record it as a todo" in thoughts[-1].get("text", ""), "thought text is incomplete")

    # The tool call: started, then finished, with Hermes's own title and kind.
    expect(len(tools) >= 2, f"expected two tool updates, got {len(tools)}")
    if len(tools) >= 2:
        expect([t.get("status") for t in tools[:2]] == ["in_progress", "completed"],
               f"tool statuses: {[t.get('status') for t in tools]}")
        expect(len({t.get("tool_call_id") for t in tools}) == 1, "tool updates do not share one tool_call_id")
        title = str(tools[0].get("title", ""))
        expect(title.startswith(ModelHandler.tool) and title != ModelHandler.tool,
               f"tool title {title!r} is not Hermes's ACP title (acp_adapter.tools.build_tool_title moved?)")
        expect(isinstance(tools[0].get("locations"), list), "tool locations is not a list")
        if ModelHandler.tool == "read_file":
            expect(tools[0].get("kind") == "read", f"tool kind: {tools[0].get('kind')!r} (ACP kind map moved?)")
            expect(tools[0].get("locations") == [NOTE_PATH], f"tool locations: {tools[0].get('locations')!r}")

    # One turn, one id, across every channel.
    all_ids = {c.get("session_id") for c in answers + thoughts + tools}
    expect(len(all_ids) == 1, f"channels disagree on the turn id: {all_ids}")
    return failures


def _check_fleet(reports: list) -> list[str]:
    """The turn, as the node's fleet socket saw it."""
    failures = []

    def expect(cond, message):
        if not cond:
            failures.append(message)

    expect(reports, "no fleet report reached the node's socket")
    for r in reports:
        expect(r.get("agent") == AGENT, f"fleet report not from the agent: {r}")
        expect(r.get("roomId") == ROOM, f"fleet report for the wrong room: {r}")
        expect(r.get("reader") == READER, f"fleet report for the wrong reader: {r}")
        expect(isinstance(r.get("at"), int) and abs(r["at"] / 1000 - time.time()) < 600, f"fleet report time: {r}")
    types = [r.get("event", {}).get("type") for r in reports]
    expect(types[:1] == ["turn-started"], f"the first fleet report is not turn-started: {types}")
    expect(types[-1:] == ["turn-finished"], f"the last fleet report is not turn-finished: {types}")
    steps = [r["event"] for r in reports if r.get("event", {}).get("type") == "step"]
    expect([(s.get("completed"), s.get("total")) for s in steps] == [(0, 1), (1, 1)],
           f"steps: {[(s.get('completed'), s.get('total')) for s in steps]}")
    if steps:
        title = str(steps[0].get("title", ""))
        expect(title.startswith(ModelHandler.tool) and len(title) <= 60,
               f"step title {title!r} is not Hermes's ACP title, bounded for the card")
    # The card's Writing phase: said once, when the answer began streaming
    # after the tool, from the text stream (not the reasoning), with no text.
    writing = [i for i, t in enumerate(types) if t == "writing"]
    last_step = max((i for i, t in enumerate(types) if t == "step"), default=-1)
    expect(len(writing) == 1 and writing[0] > last_step,
           f"the answer beginning is not one writing report after the steps: {types}")
    if writing:
        expect(reports[writing[0]].get("event") == {"type": "writing"},
               f"a writing report carries more than that: {reports[writing[0]].get('event')}")
    finished = reports[-1].get("event", {}) if reports else {}
    expect(finished == {"type": "turn-finished", "total": 1, "failed": 0}, f"turn-finished: {finished}")
    return failures


def _check_what_no_hook_covers() -> list[str]:
    """What the fleet reports read from Hermes outside its hook payloads."""
    import inspect

    import hermes_cli
    from hermes_cli.plugins import VALID_HOOKS

    failures = []
    for hook in ("pre_approval_request", "post_approval_response"):
        if hook not in VALID_HOOKS:
            failures.append(f"Hermes has no {hook} hook any more: approvals will not reach the fleet card")

    # The approval hooks must carry the turn they belong to, or an approval
    # cannot be placed in its room.
    try:
        from tools import approval_context
        source = inspect.getsource(approval_context._fire_approval_hook)
        for key in ("session_id", "turn_id"):
            if key not in source:
                failures.append(f"approval hooks no longer carry {key}: approvals will not reach the fleet card")
    except Exception as exc:
        failures.append(f"could not read Hermes's approval hook dispatch: {exc}")

    # The answer's event id is read off this log line; nothing else gives it.
    root = pathlib.Path(hermes_cli.__file__).resolve().parent.parent
    adapter = root / "plugins" / "platforms" / "matrix" / "adapter.py"
    try:
        text = adapter.read_text()
        needle = 'logger.info("Matrix: sent event %s to %s", last_event_id, chat_id)'
        if needle not in text:
            failures.append(f"{adapter} no longer logs {needle!r}: answer pushes lose their turn counts")
    except OSError as exc:
        failures.append(f"could not read Hermes's Matrix adapter: {exc}")
    return failures


# ─── Remote bench ────────────────────────────────────────────────────────────

BENCH_ID = "0123456789abcdef0123456789abcdef"

# The equivalence the rewrite claims: for each edit, replace mode on a local backend and the V4A
# patch the plugin rewrites it into leave the same file, and fail together.
EQUIVALENCE = [
    ("mid-line fragment", "def f():\n    return 'alpha beta gamma'\n", "beta", "BETA"),
    ("whole lines", "def f():\n    return 1\n\n\ndef g():\n    return 2\n", "def g():\n    return 2\n", "def g():\n    return 3\n"),
    ("duplicate old_string", "x = 1\ny = 0\nx = 1\n", "x = 1", "x = 2"),
    ("whitespace-sensitive", "def f():\n\treturn 1  \n    return 1\n", "\treturn 1  ", "\treturn 10  "),
    ("CRLF file, one line", "a\r\nbeta\r\nc\r\n", "beta", "BETA"),
    ("CRLF file, across lines", "a\r\nbeta\r\nc\r\n", "a\nbeta", "A\nBETA"),
]


def _bench_turn(model, AIAgent, session_id: str, tool: dict) -> tuple:
    """One turn whose model calls *tool*; returns (system prompt, tool result) as Hermes sent them."""
    ModelHandler.forced = tool
    first = len(ModelHandler.requests)
    agent = AIAgent(
        base_url=f"http://127.0.0.1:{model.server_port}/v1", api_key="contract-key", provider="custom", model=MODEL,
        quiet_mode=True, skip_context_files=True, skip_memory=True, enabled_toolsets=["file"], platform="cli",
        session_id=session_id,
    )
    try:
        agent.run_conversation("Edit the file.")
    finally:
        ModelHandler.forced = None
    turn = [r for r in ModelHandler.requests[first:] if r.get("stream")]
    system = next((m.get("content") for m in (turn[0].get("messages") if turn else []) if m.get("role") == "system"), "")
    results = [m.get("content") for r in turn for m in r.get("messages") or [] if m.get("role") == "tool"]
    if isinstance(system, list):
        system = " ".join(str(part.get("text", "")) for part in system if isinstance(part, dict))
    return str(system or ""), str(results[-1] if results else "")


def _check_bench(home: pathlib.Path, model, AIAgent) -> list[str]:
    """Attached, a replace-mode patch is rewritten into V4A and lands exactly as replace mode
    would, only under the working directory, and the model is told where it is working. Detached,
    none of that happens."""
    # Attached, replace mode is made to fail at the backend, as it does on a remote bench, and the
    # path that ran is recorded: an attached edit may land only through V4A.
    from tools import file_operations as fo

    used: list[str] = []
    attached = [False]
    real_replace, real_v4a = fo.ShellFileOperations.patch_replace, fo.ShellFileOperations.patch_v4a

    def replace_seen(self, *a, **k):
        used.append("replace")
        if attached[0]:
            raise RuntimeError("replace mode reached the backend (as on a remote bench, it cannot land)")
        return real_replace(self, *a, **k)

    # What a terminal backend would forward, read inside the tool call itself: the passthrough
    # set is a context variable in some Hermes versions, so only the tool's own context counts.
    forwarded: list[dict] = []

    def v4a_seen(self, *a, **k):
        used.append("v4a")
        if attached[0]:
            from tools.environments.remote_common import resolve_passthrough_env

            forwarded.append(resolve_passthrough_env()[0])
        return real_v4a(self, *a, **k)

    fo.ShellFileOperations.patch_replace, fo.ShellFileOperations.patch_v4a = replace_seen, v4a_seen
    try:
        return _bench_scenarios(home, model, AIAgent, used, attached, forwarded) + _hermes_unit_tests()
    finally:
        fo.ShellFileOperations.patch_replace, fo.ShellFileOperations.patch_v4a = real_replace, real_v4a


def _bench_scenarios(home: pathlib.Path, model, AIAgent, used: list, attached: list, forwarded: list) -> list[str]:
    failures = []

    def expect(cond, message):
        if not cond:
            failures.append(message)

    bench = home / "bench"
    bench.mkdir()
    state = home / "agentpod-bench.json"

    def attach():
        state.write_text(json.dumps({"version": 1, "bench_id": BENCH_ID, "working_directory": str(bench),
                                     "valid_before": "2099-01-01T00:00:00Z"}))
        attached[0] = True

    def detach():
        state.unlink()
        attached[0] = False

    def edit(name: str, content: str, args: dict, session: str) -> tuple:
        """(file after, tool result, paths used) for one patch call on a fresh copy of content."""
        target = bench / name
        target.write_bytes(content.encode())
        used.clear()
        _, result = _bench_turn(model, AIAgent, session, {"name": "patch", "args": {"path": str(target), **args}})
        return target.read_bytes().decode(), result, list(used)

    for i, (name, content, old, new) in enumerate(EQUIVALENCE):
        args = {"old_string": old, "new_string": new}
        direct, direct_result, direct_used = edit(f"eq{i}.txt", content, args, f"contract-direct-{i}")
        attach()
        try:
            rewritten, rewritten_result, rewritten_used = edit(f"eq{i}.txt", content, args, f"contract-v4a-{i}")
        finally:
            detach()
        expect(direct_used == ["replace"], f"{name}: detached, the edit did not run as replace mode: {direct_used}")
        expect(rewritten_used in (["v4a"], []), f"{name}: attached, the edit reached {rewritten_used}, not V4A alone")
        expect(rewritten == direct, f"{name}: V4A left {rewritten!r}, replace mode {direct!r} "
                                    f"(v4a: {rewritten_result[:200]}; replace: {direct_result[:200]})")
        failed_direct, failed_v4a = direct == content, rewritten == content
        expect(failed_direct == failed_v4a, f"{name}: one mode changed the file and the other did not")
        if name == "duplicate old_string":
            expect(failed_direct and failed_v4a, f"{name}: an ambiguous edit landed")
        elif not name.startswith("CRLF file, across"):
            expect(not failed_direct, f"{name}: replace mode did not apply ({direct_result[:200]})")

    attach()
    target = bench / "outside-check.txt"
    target.write_text("keep\n")
    outside = home / "outside.txt"
    outside.write_text("keep\n")
    used.clear()
    system, result = _bench_turn(model, AIAgent, "contract-outside",
                                 {"name": "patch", "args": {"path": str(outside), "old_string": "keep", "new_string": "lost"}})
    expect(outside.read_text() == "keep\n" and used == [] and "exposes only" in result,
           f"attached: a path outside the working directory was edited or not refused: {used} {result[:200]}")
    expect(BENCH_ID in system and str(bench) in system, "attached: the bench note is not in the session's system prompt")

    used.clear()
    _, result = _bench_turn(model, AIAgent, "contract-replace-all", {"name": "patch", "args": {
        "path": str(target), "old_string": "keep", "new_string": "lost", "replace_all": True}})
    expect(target.read_text() == "keep\n" and used == [] and ('mode=\\"patch\\"' in result or 'mode="patch"' in result),
           f"attached: replace_all was not blocked with a V4A hint: {used} {result[:200]}")

    # Attached, a tool call registers the agent's git identity as passthrough, so the SSH
    # backend's next command sends it (SendEnv) and the bench commits as this agent.
    identity = {"GIT_AUTHOR_NAME": "Contract Agent", "GIT_AUTHOR_EMAIL": "contract-agent@agents.example",
                "GIT_COMMITTER_NAME": "Contract Agent", "GIT_COMMITTER_EMAIL": "contract-agent@agents.example"}
    saved = {k: os.environ.get(k) for k in identity}
    os.environ.update(identity)
    try:
        forwarded.clear()
        edit("identity.txt", "keep\n", {"old_string": "keep", "new_string": "kept"}, "contract-identity")
        got = forwarded[-1] if forwarded else {}
        expect({k: got.get(k) for k in identity} == identity,
               f"attached: the git identity is not forwarded to the bench: {sorted(got)} ({len(forwarded)} calls)")
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    detach()
    system, _ = _bench_turn(model, AIAgent, "contract-detached", {"name": "read_file", "args": {"path": str(target)}})
    expect(BENCH_ID not in system, "detached: the bench note is still in the system prompt")
    return failures


def _hermes_unit_tests() -> list[str]:
    """The plugin's unit tests that need Hermes's own parser, run here where Hermes is installed."""
    import importlib.util
    import unittest

    spec = importlib.util.spec_from_file_location("agentpod_live_tests", PLUGIN_DIR / "test_agentpod_live.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(module.ReplaceAsV4ATest)
    result = unittest.TestResult()
    suite.run(result)
    problems = [f"unit {test.id()}: {err.strip().splitlines()[-1]}" for test, err in result.failures + result.errors]
    problems += [f"unit {test.id()} was skipped inside Hermes: {why}" for test, why in result.skipped]
    if result.testsRun == 0:
        problems.append("the plugin's parser unit tests did not run")
    return problems


def _report(failures: list[str], home: pathlib.Path) -> int:
    shutil.rmtree(home, ignore_errors=True)
    kinds = {}
    for e in MatrixHandler.sent:
        kinds[e["type"]] = kinds.get(e["type"], 0) + 1
    print(f"model requests: {len(ModelHandler.requests)}; to-device events: {kinds}")
    if failures:
        print("CONTRACT BROKEN:")
        for f in failures:
            print(f"  - {f}")
        return 1
    print("contract holds")
    return 0


if __name__ == "__main__":
    sys.exit(main())
