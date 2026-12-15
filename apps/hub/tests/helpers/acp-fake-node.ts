/**
 * Fake node with scripted ACP agents — shared by the ACP session-service
 * tests (Task 4) and the ACP WS route tests (Task 5).
 *
 * Like the real node-agent it keys agent processes on (station key, instance):
 * each `acp.open` with a fresh instance spawns a new scripted agent with its
 * OWN process session id, attach stream and prompt state, so concurrent hub
 * sessions on one station can be verified to stream independently. With
 * `legacyOpen` it behaves like a pre-slice-4b node instead: one process per
 * station key, the same `sessionId` for every instance, no echo.
 *
 * Speaks the node-gateway wire protocol (req/res, stream, input, cancel) and,
 * behind `acp.open` / `acp.attach`, scripts a minimal ACP agent:
 *
 *   - `initialize`       → {protocolVersion: 1, agentCapabilities: {}}
 *   - `session/new`      → {sessionId: opts.agentSessionId}
 *   - `session/prompt`   → streams a `session/update` agent_message_chunk;
 *                          optionally issues `session/request_permission` and
 *                          awaits the client's outcome before finishing the
 *                          turn with {stopReason: "end_turn"};
 *                          with `hangPrompt` the turn stays open until cancel.
 *   - `session/cancel`   → resolves the in-flight prompt with
 *                          {stopReason: "cancelled"}.
 *
 * `acp.close` only DETACHES the process by default — it does not pretend to kill
 * the agent. Pass `exitOnClose` for the real thing (exit frame + eof on every
 * attached stream); a test that cares what closing a process does to whoever is
 * attached to it MUST set that flag, or it is proving nothing.
 *
 * `opts` is held by reference: tests may mutate `opts.permission` between
 * prompts (e.g. to flip the toolCall kind for accept-edits coverage).
 */

import { pollUntil, waitForNodeOnline } from "./wait";

// `pollUntil` used to live here; it now has a home alongside the other
// deterministic waits. Re-exported so existing importers keep working.
export { pollUntil };

const encoder = new TextEncoder();

const b64encode = (s: string) => Buffer.from(encoder.encode(s)).toString("base64");

export interface FakePermissionConfig {
  /** ToolKind used in the request_permission toolCall (default "execute"). */
  toolKind?: string;
  options?: Array<{ optionId: string; name: string; kind: string }>;
}

export interface FakeAcpNodeOpts {
  stationKey?: string;
  /** Node-process session id returned by acp.open (default "acp-proc-1"). */
  processSessionId?: string;
  /** ACP protocol session id returned by session/new (default "sess_agent_1"). */
  agentSessionId?: string;
  workspacePath?: string;
  /** When set, session/prompt issues a session/request_permission. Mutable. */
  permission?: FakePermissionConfig | null;
  /** Hold the prompt turn open until session/cancel arrives (or releasePrompt). */
  hangPrompt?: boolean;
  /**
   * With hangPrompt: open the turn without the opening "Working on it" chunk,
   * so a test decides when (and whether) the agent says anything.
   */
  quietHang?: boolean;
  /** Ignore session/cancel: a hanging prompt stays open until releasePrompt(). */
  ignoreCancel?: boolean;
  /** Reject session/prompt without emitting an agent update (provider failure). */
  failPrompt?: string;
  /** With failPrompt: the JSON-RPC error's code and data, as a real adapter sends them. */
  failPromptCode?: number;
  failPromptData?: unknown;
  /** Complete session/prompt without emitting an update (adapter false success). */
  silentPrompt?: boolean;
  /**
   * Open each turn with a session_info_update carrying this as
   * `_meta.sessionKey`, as OpenClaw does ("agent:fern:main"). It is how the
   * hub learns the harness's own name for a session.
   */
  harnessSessionKey?: string;
  /** Respond to acp.open with ok:false and this error. */
  failOpen?: string;
  /**
   * What the node answers on an acp.open that asks for its MCP proxy (`mcpProxy`): the names
   * of the servers it injected. Absent: it injects nothing (a node that does not serve the
   * station, or a harness without HTTP MCP).
   */
  mcpProxyEcho?: string[];
  /**
   * What `acp.transport` answers — the node's verdict on whether the harness can
   * still reach the thing it talks THROUGH.
   *
   * Absent means the verb is never answered at all, which is what an older node
   * does, and the hub must read that as "unknown" rather than "down". Mutable, so a
   * test can take the gateway away and give it back.
   */
  transport?: { supported: boolean; reachable: boolean; detail?: string } | null;
  /**
   * Behave like a node from before slice 4b: accept acp.open but answer with
   * only {sessionId} — never echoing the requested instance. That missing echo
   * is exactly how the hub detects an old node and degrades to one session per
   * station. Default (false) is a modern node, which echoes the instance.
   */
  legacyOpen?: boolean;
  /**
   * Model what a real node does on acp.close: the agent process is KILLED, so
   * every stream attached to it gets the in-band exit frame and then eof —
   * including a sibling session's stream when the process is shared. Off by
   * default (close just detaches), because most tests close only their own
   * process and would otherwise race their own teardown.
   */
  exitOnClose?: boolean;
  /** Refuse every acp.close (ok: false): a node that cannot confirm the process is gone. Read per request. */
  closeFails?: boolean;
  /**
   * Never answer the named handshake request (wedged-agent simulation).
   * Mutable — clear it between createSession attempts to let one succeed.
   */
  hangHandshake?: "initialize" | "session/new";
  /**
   * What the scripted agent says it accepts at `initialize`
   * (`agentCapabilities.promptCapabilities`). Absent: says nothing, as the
   * fake always did — which the hub must read as "no images".
   */
  promptCapabilities?: Record<string, boolean>;
  /**
   * Speak as a Salaam station: `initialize` declares Salaam's ACP and execution features, the
   * agent answers `session/load`, and the node answers the `salaam.*` authority verbs with
   * receipts for the binding it was sent (one admission per hub session id). Every authority
   * request is recorded in `salaamRequests`. A revoke for a binding never admitted is confirmed
   * with a revoked tombstone, as Salaam answers a stop that overtakes admission. `salaam.oldDaemon` leaves `continued_from` off the
   * receipts, as a Salaam from before resume does.
   */
  salaam?: { oldDaemon?: boolean };
}

/** One scripted agent process, as spawned by an `acp.open`. */
export interface FakeAgentProcess {
  /** Instance requested on the acp.open that spawned it (null: none sent). */
  instance: string | null;
  /** Node-side process session id (what acp.open returned). */
  sessionId: string;
  /** ACP protocol session id this process answers session/new with. */
  agentSessionId: string;
  /** JSON-RPC messages THIS process received from the hub. */
  agentReceived: Array<Record<string, unknown>>;
  /** Permission outcomes THIS process received, in order. */
  permissionOutcomes: unknown[];
}

export interface FakeAcpNode {
  ws: WebSocket;
  opts: FakeAcpNodeOpts;
  /** Raw gateway messages received by the node (JSON strings). */
  nodeMsgs: string[];
  /** Parsed JSON-RPC messages the scripted agents received, all processes. */
  agentReceived: Array<Record<string, unknown>>;
  /** Outcomes the agents received for their permission requests, in order. */
  permissionOutcomes: unknown[];
  /** Scripted agent processes, in the order acp.open spawned them. */
  processes: FakeAgentProcess[];
  /** Every `salaam.*` request the node answered, in order (verb + params). */
  salaamRequests: Array<{ verb: string; params: Record<string, unknown> }>;
  /** The process spawned for a given acp.open instance, if any. */
  processFor(instance: string): FakeAgentProcess | undefined;
  /** Complete the OLDEST still-hanging prompt turn with the given stopReason. */
  releasePrompt(stopReason?: string): void;
  /** The oldest hanging turn's agent says `text` (an agent_message_chunk). */
  agentSays(text: string): void;
  /** The first live process sends an unsolicited message, with no prompt in flight. */
  agentWakes(text: string): void;
  close(): void;
}

export function parsedNodeMsgs(raw: string[]): Record<string, unknown>[] {
  return raw
    .map((r) => {
      try {
        return JSON.parse(r) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((m): m is Record<string, unknown> => m !== null);
}

export async function connectFakeAcpNode(
  serverPort: number,
  nodeId: string,
  nodeSecret: string,
  opts: FakeAcpNodeOpts = {}
): Promise<FakeAcpNode> {
  const stationKey = opts.stationKey ?? "acp-sess-station";
  const processSessionId = opts.processSessionId ?? "acp-proc-1";
  const agentSessionId = opts.agentSessionId ?? "sess_agent_1";

  const ws = new WebSocket(`ws://localhost:${serverPort}/public/nodes/gateway`, {
    headers: { Authorization: `Bearer ${nodeId}:${nodeSecret}` },
  } as RequestInit & { headers: Record<string, string> });

  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error("Node WS connection error"));
  });

  const nodeMsgs: string[] = [];
  const agentReceived: Array<Record<string, unknown>> = [];
  const permissionOutcomes: unknown[] = [];

  // ── Agent-side state, one record per spawned process ────────────────────────
  interface Proc extends FakeAgentProcess {
    /** Set by acp.close: a closed process is never reused by a later open. */
    closed: boolean;
    /** Stream that carries this process's output (the latest acp.attach). */
    attachId: string | null;
    /**
     * EVERY stream ever attached to this process. Normally one — but a shared
     * (legacy) process can have a sibling session attached too, and killing the
     * process has to reach all of them.
     */
    attachIds: string[];
    streamSeq: number;
    inputBuffer: string;
    pendingPrompts: Array<string | number>;
    permCounter: number;
    outQueue: string[];
    pendingAgentRequests: Map<string, (msg: Record<string, unknown>) => void>;
  }

  const processes: Proc[] = [];
  const decoder = new TextDecoder();
  const salaamRequests: Array<{ verb: string; params: Record<string, unknown> }> = [];
  /** Salaam admissions by hub session id. */
  const admissions = new Map<
    string,
    { admission_id: string; session_id: string; lease: number; revoked: boolean; continued_from: string | null }
  >();
  const salaamStatus = (binding: { hub_session_id: string }) => {
    const a = admissions.get(binding.hub_session_id)!;
    return {
      admission_id: a.admission_id,
      session_id: a.session_id,
      binding,
      binding_digest: "fixture",
      lease_sequence: a.lease,
      expires_at: Date.now() + 90_000,
      authorized: !a.revoked && a.lease > 0,
      revoked: a.revoked,
      owned_execution_stopped: true,
      unresolved_operations: [],
      active_attempts: [],
      interrupted_attempts: [],
      ...(opts.salaam?.oldDaemon ? {} : { continued_from: a.continued_from }),
    };
  };

  const spawnProcess = (instance: string | null): Proc => {
    const n = processes.length;
    const proc: Proc = {
      instance,
      // The first process keeps the configured ids so single-session tests read
      // exactly as before; later ones are suffixed so they are distinguishable.
      sessionId: n === 0 ? processSessionId : `${processSessionId}-${n + 1}`,
      agentSessionId: n === 0 ? agentSessionId : `${agentSessionId}-${n + 1}`,
      agentReceived: [],
      permissionOutcomes: [],
      closed: false,
      attachId: null,
      attachIds: [],
      streamSeq: 0,
      inputBuffer: "",
      pendingPrompts: [],
      permCounter: 0,
      outQueue: [],
      pendingAgentRequests: new Map(),
    };
    processes.push(proc);
    return proc;
  };

  /** Send one JSON-RPC message from a process to the hub (as a stream chunk). */
  const sendAgent = (proc: Proc, msg: Record<string, unknown>) => {
    const line = JSON.stringify(msg) + "\n";
    if (proc.attachId === null) {
      proc.outQueue.push(line);
      return;
    }
    ws.send(
      JSON.stringify({
        type: "stream",
        id: proc.attachId,
        seq: proc.streamSeq++,
        chunk: b64encode(line),
        eof: false,
        enc: "base64",
      })
    );
  };

  /** Respond to a SPECIFIC prompt request (the turn's own id). */
  const respondTo = (
    proc: Proc,
    id: string | number,
    result: Record<string, unknown>
  ) => {
    const i = proc.pendingPrompts.indexOf(id);
    if (i === -1) return;
    proc.pendingPrompts.splice(i, 1);
    sendAgent(proc, { jsonrpc: "2.0", id, result });
  };

  /** Respond to a process's OLDEST pending prompt (cancel semantics). */
  const respondOldest = (proc: Proc, result: Record<string, unknown>) => {
    const id = proc.pendingPrompts.shift();
    if (id === undefined) return;
    sendAgent(proc, { jsonrpc: "2.0", id, result });
  };

  const runPromptTurn = async (
    proc: Proc,
    msg: { id: string | number; params: { sessionId: string } }
  ) => {
    proc.pendingPrompts.push(msg.id);
    if (opts.harnessSessionKey) {
      sendAgent(proc, {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: proc.agentSessionId,
          update: {
            sessionUpdate: "session_info_update",
            title: "Are you here?",
            _meta: { kind: "direct", sessionKey: opts.harnessSessionKey },
          },
        },
      });
    }
    if (opts.failPrompt) {
      const id = proc.pendingPrompts.shift();
      if (id !== undefined) {
        sendAgent(proc, {
          jsonrpc: "2.0",
          id,
          error: {
            code: opts.failPromptCode ?? -32000,
            message: opts.failPrompt,
            ...(opts.failPromptData === undefined ? {} : { data: opts.failPromptData }),
          },
        });
      }
      return;
    }
    if (opts.silentPrompt) {
      respondOldest(proc, { stopReason: "end_turn" });
      return;
    }
    if (opts.hangPrompt && opts.quietHang) return;
    sendAgent(proc, {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: proc.agentSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Working on it" },
        },
      },
    });

    const perm = opts.permission;
    if (perm) {
      const permId = `perm-${proc.sessionId}-${++proc.permCounter}`;
      const options = perm.options ?? [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ];
      const resp = await new Promise<Record<string, unknown>>((resolve) => {
        proc.pendingAgentRequests.set(permId, resolve);
        sendAgent(proc, {
          jsonrpc: "2.0",
          id: permId,
          method: "session/request_permission",
          params: {
            sessionId: proc.agentSessionId,
            toolCall: {
              toolCallId: "tc-1",
              title: "Do the thing",
              kind: perm.toolKind ?? "execute",
            },
            options,
          },
        });
      });
      const result = resp.result as
        | { outcome?: { outcome: string; optionId?: string } }
        | undefined;
      const outcome = result?.outcome;
      proc.permissionOutcomes.push(outcome ?? resp);
      permissionOutcomes.push(outcome ?? resp);
      if (!outcome || outcome.outcome === "cancelled") {
        respondTo(proc, msg.id, { stopReason: "cancelled" });
        return;
      }
      if (
        outcome.outcome === "selected" &&
        String(outcome.optionId).startsWith("reject")
      ) {
        respondTo(proc, msg.id, { stopReason: "end_turn" });
        return;
      }
    }

    if (opts.hangPrompt) return; // held open until session/cancel or releasePrompt

    sendAgent(proc, {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: proc.agentSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Done" },
        },
      },
    });
    respondTo(proc, msg.id, { stopReason: "end_turn" });
  };

  const handleAgentMsg = (proc: Proc, msg: Record<string, unknown>) => {
    proc.agentReceived.push(msg);
    agentReceived.push(msg);
    const method = msg.method as string | undefined;
    const id = msg.id as string | number | undefined;

    if (method === "initialize") {
      if (opts.hangHandshake === "initialize") return; // wedged agent
      sendAgent(proc, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: opts.promptCapabilities
            ? { promptCapabilities: opts.promptCapabilities }
            : {},
          ...(opts.salaam
            ? {
                _meta: {
                  "salaam.dev/features": { promptReceipts: 1, updateIds: 1 },
                  "salaam.dev/executionFeatures": { failures: 1, cancellationReceipts: 1, toolSemantics: 1 },
                },
              }
            : {}),
        },
      });
    } else if (method === "session/load" && opts.salaam) {
      sendAgent(proc, { jsonrpc: "2.0", id, result: {} });
    } else if (method === "session/new") {
      if (opts.hangHandshake === "session/new") return; // wedged agent
      sendAgent(proc, {
        jsonrpc: "2.0",
        id,
        result: { sessionId: proc.agentSessionId },
      });
    } else if (method === "session/prompt") {
      void runPromptTurn(
        proc,
        msg as { id: string | number; params: { sessionId: string } }
      );
    } else if (method === "session/cancel") {
      if (!opts.ignoreCancel) respondOldest(proc, { stopReason: "cancelled" });
    } else if (method === undefined && id !== undefined) {
      // Response to an agent-initiated request (e.g. request_permission).
      proc.pendingAgentRequests.get(String(id))?.(msg);
      proc.pendingAgentRequests.delete(String(id));
    } else if (id !== undefined) {
      sendAgent(proc, {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `method not found: ${method}` },
      });
    }
  };

  ws.onmessage = (e) => {
    const raw = String(e.data);
    nodeMsgs.push(raw);
    const msg = JSON.parse(raw) as Record<string, unknown>;

    if (msg.type === "input") {
      // Hub → agent bytes, keyed by the PROCESS session id: route to that
      // process, buffer, split into JSON-RPC lines, dispatch.
      const proc = processes.find((p) => p.sessionId === String(msg.id));
      if (!proc) return; // input for an unknown process — drop.
      proc.inputBuffer += decoder.decode(Buffer.from(String(msg.data), "base64"));
      let nl: number;
      while ((nl = proc.inputBuffer.indexOf("\n")) !== -1) {
        const line = proc.inputBuffer.slice(0, nl).trim();
        proc.inputBuffer = proc.inputBuffer.slice(nl + 1);
        if (!line) continue;
        try {
          handleAgentMsg(proc, JSON.parse(line) as Record<string, unknown>);
        } catch {
          // Not JSON — ignore.
        }
      }
      return;
    }

    if (msg.type === "req") {
      const id = msg.id as string;
      if (opts.salaam && typeof msg.verb === "string" && msg.verb.startsWith("salaam.")) {
        const params = msg.params as { binding: { hub_session_id: string }; lease_sequence?: number; continue_from?: string };
        salaamRequests.push({ verb: msg.verb, params: params as unknown as Record<string, unknown> });
        const key = params.binding.hub_session_id;
        if (msg.verb === "salaam.admit" && !admissions.has(key))
          admissions.set(key, {
            admission_id: crypto.randomUUID(),
            session_id: crypto.randomUUID(),
            lease: 0,
            revoked: false,
            continued_from: params.continue_from ?? null,
          });
        // As Salaam does, a stop that overtakes admission leaves a revoked tombstone and is
        // confirmed: the execution never started, so it is stopped, and a late admit cannot start it.
        if (msg.verb === "salaam.revoke" && !admissions.has(key))
          admissions.set(key, {
            admission_id: crypto.randomUUID(),
            session_id: crypto.randomUUID(),
            lease: 0,
            revoked: true,
            continued_from: null,
          });
        if (!admissions.has(key)) {
          ws.send(JSON.stringify({ type: "res", id, ok: false, error: "admission not found" }));
          return;
        }
        if (msg.verb === "salaam.renew") admissions.get(key)!.lease = params.lease_sequence ?? 0;
        if (msg.verb === "salaam.revoke") admissions.get(key)!.revoked = true;
        ws.send(JSON.stringify({ type: "res", id, ok: true, data: salaamStatus(params.binding) }));
        return;
      }
      switch (msg.verb) {
        case "detect":
          ws.send(
            JSON.stringify({
              type: "res",
              id,
              ok: true,
              data: [
                {
                  key: stationKey,
                  harness: "opencode",
                  kind: "leaf",
                  displayName: "ACP Session Test",
                  parentKey: null,
                  workspacePath: opts.workspacePath ?? "/workspace/acptest",
                  capabilities: ["health", "acp"],
                  adopted: false,
                },
              ],
            })
          );
          break;

        case "acp.transport": {
          // No configured answer: behave like a node that does not know the verb.
          if (!opts.transport) {
            ws.send(JSON.stringify({ type: "res", id, ok: false, error: "unknown verb" }));
            break;
          }
          ws.send(
            JSON.stringify({
              type: "res",
              id,
              ok: true,
              data: {
                supported: opts.transport.supported,
                reachable: opts.transport.reachable,
                ...(opts.transport.detail ? { detail: opts.transport.detail } : {}),
              },
            })
          );
          break;
        }

        case "acp.open":
          if (opts.failOpen) {
            ws.send(
              JSON.stringify({ type: "res", id, ok: false, error: opts.failOpen })
            );
          } else {
            const params = msg.params as { instance?: string; mcpProxy?: { stationId: string } } | undefined;
            const instance = params?.instance ?? null;
            const proxied = params?.mcpProxy && opts.mcpProxyEcho ? { mcpProxy: opts.mcpProxyEcho } : {};
            const echo = !opts.legacyOpen && instance !== null;
            // Modern node: (key, instance) → its own process. Legacy node: ONE
            // process per station key, handed back for every instance — the
            // shared-process hazard the hub must refuse to build on.
            const open = processes.filter((p) => !p.closed);
            const proc = opts.legacyOpen
              ? open[0] ?? spawnProcess(instance)
              : open.find((p) => p.instance === instance) ??
                spawnProcess(instance);
            ws.send(
              JSON.stringify({
                type: "res",
                id,
                ok: true,
                data: echo
                  ? { sessionId: proc.sessionId, instance, ...proxied }
                  : { sessionId: proc.sessionId, ...proxied },
              })
            );
          }
          break;

        case "acp.attach": {
          const wanted = (msg.params as { sessionId?: string } | undefined)
            ?.sessionId;
          const proc = processes.find((p) => p.sessionId === String(wanted));
          if (!proc) break;
          proc.attachId = id;
          proc.attachIds.push(id);
          // Flush agent messages queued before the attach stream existed.
          for (const line of proc.outQueue.splice(0)) {
            ws.send(
              JSON.stringify({
                type: "stream",
                id,
                seq: proc.streamSeq++,
                chunk: b64encode(line),
                eof: false,
                enc: "base64",
              })
            );
          }
          break;
        }

        case "acp.close": {
          const wanted = (msg.params as { sessionId?: string } | undefined)
            ?.sessionId;
          const proc = processes.find((p) => p.sessionId === String(wanted));
          if (opts.closeFails) {
            ws.send(JSON.stringify({ type: "res", id, ok: false, error: "close failed" }));
            break;
          }
          if (proc) {
            if (opts.exitOnClose && !proc.closed) {
              // The process dies: exit frame then eof on every attached stream,
              // a sibling's included. This is how closing a SHARED process takes
              // the other session down with it on a real node.
              for (const streamId of proc.attachIds) {
                ws.send(
                  JSON.stringify({
                    type: "stream",
                    id: streamId,
                    seq: proc.streamSeq++,
                    chunk: b64encode(
                      JSON.stringify({ event: "exit", reason: "closed" })
                    ),
                    eof: false,
                    enc: "base64",
                  })
                );
                ws.send(
                  JSON.stringify({
                    type: "stream",
                    id: streamId,
                    seq: proc.streamSeq++,
                    chunk: null,
                    eof: true,
                  })
                );
              }
            }
            proc.closed = true;
            proc.attachId = null;
          }
          ws.send(
            JSON.stringify({ type: "res", id, ok: true, data: { ok: true } })
          );
          break;
        }
      }
    }
  };

  // onOpen → verifyNodeCredential (argon2id) → connectionManager.register is
  // slower than any fixed sleep is safe against under full-suite load; wait for
  // the registration itself.
  await waitForNodeOnline(nodeId);

  return {
    ws,
    opts,
    nodeMsgs,
    agentReceived,
    permissionOutcomes,
    processes,
    salaamRequests,
    processFor: (instance: string) =>
      processes.find((p) => p.instance === instance),
    /** Oldest hanging turn across processes, in process-spawn order. */
    releasePrompt: (stopReason = "end_turn") => {
      const proc = processes.find((p) => p.pendingPrompts.length > 0);
      if (proc) respondOldest(proc, { stopReason });
    },
    agentSays: (text: string) => {
      const proc = processes.find((p) => p.pendingPrompts.length > 0);
      if (!proc) return;
      sendAgent(proc, {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: proc.agentSessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        },
      });
    },
    agentWakes: (text: string) => {
      const proc = processes.find((p) => !p.closed);
      if (!proc) return;
      sendAgent(proc, {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: proc.agentSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "fake-unsolicited-wake",
            content: { type: "text", text },
          },
        },
      });
    },
    close: () => ws.close(),
  };
}
