/**
 * The stubbed hub shared by the shot script and the sweep: the canonical sample fleet, a static
 * server for build/ with the SPA fallback, and stubPage(page, opts) which answers every hub request
 * (opts: state, signedOut, chat, health, changes, activity, admin) and refuses everything else.
 */
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, extname, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const BUILD = resolve(here, "../build");
export const HUB = "https://hub.agentpod.dev";
/** The fleet's own reads: what state=loading|error|empty changes (sign-in and plane reads stay). */
const FLEET_READ = /^\/api\/(fleet|nodes|runtimes|activity|admin\/principals)/;

// ---- the sample fleet (contract shapes: NodeSummary, FleetAgent, FleetStats, StationRow) ----
// The page's clock is fixed at today's noon (Daylight's noon sky); the sample times count back from it.
export const NOON = new Date();
NOON.setHours(12, 0, 0, 0);
const ago = (min) => new Date(NOON.getTime() - min * 60_000).toISOString();
const node = (id, name, os, arch, status, agentVersion, latestVersion, lastSeen) => ({
  id, name, hostname: name, os, arch, cpuCount: 8, status, lastSeenAt: lastSeen, createdAt: ago(60 * 24 * 30),
  agentVersion, latestVersion, updateAvailable: latestVersion !== null && agentVersion !== latestVersion,
  capabilities: status === "online" ? ["posture"] : null, purpose: null, provisioned: null,
});
const NODES = [
  node("n_alpha", "alpha", "linux", "amd64", "online", "v0.1.96", "v0.1.97", ago(0)),
  node("n_foxtrot", "foxtrot", "linux", "amd64", "online", "v0.1.97", "v0.1.97", ago(0)),
  node("n_laptop", "laptop", "darwin", "arm64", "offline", "v0.1.95", null, ago(60 * 48)),
];
const byId = Object.fromEntries(NODES.map((n) => [n.id, n]));
const agent = (stationId, agentName, harness, nodeId, status) => {
  const n = byId[nodeId];
  const live = status === "running";
  return {
    stationId, nodeId, nodeName: n.name, agentName, harness, kind: "harness", nodeStatus: n.status,
    agentVersion: n.agentVersion, latestVersion: n.latestVersion, updateAvailable: n.updateAvailable,
    capabilities: ["health", "logs", "fs", "terminal", "lifecycle", "acp"], workspacePath: `/home/agents/${agentName}`,
    status, cpuPct: live ? 2.5 : null, memBytes: live ? 210_000_000 : null, uptimeSec: live ? 86_400 : null, note: null,
  };
};
const AGENTS = [
  agent("st_aster", "aster", "openclaw", "n_alpha", "running"),
  agent("st_cedar", "cedar", "hermes", "n_foxtrot", "running"),
  agent("st_jasmine", "jasmine", "claude-code", "n_foxtrot", "running"),
  agent("st_cypress", "cypress", "opencode", "n_laptop", "unknown"),
  agent("st_elm", "elm", "pi", "n_foxtrot", "error"),
];
const STATS = { nodes: { total: 3, online: 2 }, agents: { total: 5 }, updatesAvailable: 1, running: 3 };
// aster advertises every station tab (Files with write, Changes, Cleanup, the skill inventory).
const TAB_CAPS = ["fs.write", "changeset", "cleanup", "skills.inventory"];
const station = (a) => ({
  id: a.stationId, userId: "u_robin", nodeId: a.nodeId, harness: a.harness, stationKey: `${a.harness}:${a.agentName}`,
  kind: "harness", parentStationId: null, displayName: a.agentName, workspacePath: a.workspacePath,
  capabilities: a.agentName === "aster" ? [...a.capabilities, ...TAB_CAPS] : a.capabilities, matrixId: null, bridgeMatrixId: `@agent_${a.agentName}:id.agentpod.dev`, matrixIdentityMode: "bridge",
  purpose: a.agentName === "aster" ? "personal" : null,
  principalId: `p_${a.agentName}`, adoptedAt: ago(60 * 24 * 10), createdAt: ago(60 * 24 * 10),
});
const ACTIVITY = [
  { id: "a1", verb: "station.restart", stationKey: "claude-code:jasmine", nodeId: "n_foxtrot", result: "ok", createdAt: ago(0) },
  { id: "a2", verb: "station.restart", stationKey: "pi:elm", nodeId: "n_foxtrot", result: "error", createdAt: ago(5) },
  { id: "a3", verb: "station.restart", stationKey: "pi:elm", nodeId: "n_foxtrot", result: "error", createdAt: ago(6) },
  { id: "a4", verb: "node.update", nodeId: "n_foxtrot", result: "ok", createdAt: ago(180) },
  { id: "a5", verb: "fs.write", stationKey: "openclaw:aster", nodeId: "n_alpha", result: "ok", createdAt: ago(60 * 48) },
];
const RUNTIMES = [
  { id: "rt_sandbox", ownerId: "u_robin", provider: "docker", externalId: "c1", status: "online", nodeId: "n_foxtrot", name: "sandbox-pi", resourceTier: "small", harness: "pi", runtime: "runsc", statusReason: null, createdAt: ago(60 * 48), updatedAt: ago(60) },
  { id: "rt_edge", ownerId: "u_robin", provider: "cloudflare", externalId: "c2", status: "asleep", nodeId: null, name: "edge-opencode", resourceTier: "medium", harness: "opencode", runtime: null, statusReason: null, createdAt: ago(60 * 24 * 5), updatedAt: ago(60) },
  { id: "rt_scratch", ownerId: "u_robin", provider: "docker", externalId: "c3", status: "error", nodeId: null, name: "scratch-1", resourceTier: "small", harness: "none", runtime: "runc", statusReason: "no node enrolled within 2m of the start request", createdAt: ago(1), updatedAt: ago(1) },
];
const detected = (nodeId) =>
  AGENTS.filter((a) => a.nodeId === nodeId)
    .map((a) => ({ key: `${a.harness}:${a.agentName}`, harness: a.harness, kind: "leaf", displayName: a.agentName, parentKey: null, workspacePath: a.workspacePath, capabilities: a.capabilities, adopted: true }))
    .concat(nodeId === "n_alpha" ? [{ key: "codex:scratch", harness: "codex", kind: "leaf", displayName: "scratch", parentKey: null, workspacePath: "/home/robin/code/scratch", capabilities: [], adopted: false }] : []);
// ---- the station page: aster (openclaw on alpha), its session and its log ----
const session = (CHAT) => ({
  id: "as_1", stationId: "st_aster", userId: "u_robin", mode: "ask", status: CHAT === "ended" ? "ended" : "waiting",
  endedReason: CHAT === "ended" ? "ended by you" : null, createdAt: ago(3), lastEventAt: ago(0),
  title: "Your IDENTITY.md still says you live on hotel", lastSeq: 6,
});
const ev = (seq, type, payload) => ({ sessionId: "as_1", seq, type, payload, createdAt: ago(3 - seq * 0.3) });
const events = (CHAT) => [
  ev(1, "user-prompt", { text: "Your IDENTITY.md still says you live on hotel. The node is called alpha now. Can you fix that?" }),
  ev(2, "agent-update", { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "The file is in the workspace root; read it, then edit the host line." } }),
  ev(3, "agent-update", { sessionUpdate: "tool_call", toolCallId: "tc_read", title: "Read IDENTITY.md", kind: "read", status: "completed" }),
  ev(4, "agent-update", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "It says `host: hotel`. I'll change it to **alpha**." } }),
  ev(5, "permission-request", {
    toolCall: { toolCallId: "tc_edit", title: "Edit IDENTITY.md", kind: "edit" },
    options: [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
      { optionId: "reject_once", name: "Reject", kind: "reject_once" },
    ],
  }),
  ev(6, "state", { status: CHAT === "ended" ? "ended" : "waiting", ...(CHAT === "ended" ? { reason: "ended by you" } : {}) }),
];
const HEALTHS = {
  running: { running: true, pid: 4242, cpuPct: 2.5, memBytes: 210_000_000, diskBytes: 1_400_000_000, uptimeSec: 86_400, lastActivity: ago(1), note: null },
  stopped: { running: false, pid: null, cpuPct: null, memBytes: null, diskBytes: 1_400_000_000, uptimeSec: null, lastActivity: ago(90), note: null },
};
const OFF = { enabled: false, url: null, model: null, maxSeconds: null, source: "none" };
const TRANSCRIPTION = { mode: "inherit", hasApiKey: false, effective: OFF };
const SPEECH = {
  mode: "inherit", hasApiKey: false, assignedVoice: "af_heart", inheritedVoice: "af_heart", inheritedVoiceSource: "assigned",
  effective: { enabled: false, url: null, voice: "af_heart", voiceSource: "assigned", speakMode: "off", maxChars: 600, source: "none" },
};
const LOG_LINES = [
  "INFO openclaw gateway listening on 127.0.0.1:18789",
  "INFO gateway session attached (ask)",
  "WARN gateway slow upstream response: 4120 ms",
  "INFO tool read IDENTITY.md via gateway",
  "INFO matrix synced @agent_aster:id.agentpod.dev",
];
// ---- the station tabs (contract shapes: FsEntry, ChangesetStatusResult, CleanupItem, StationAuditRow) ----
const fsEntry = (path, type, size, min) => ({ name: path.split("/").pop(), path, type, size: type === "dir" ? null : size, modified: min == null ? null : ago(min) });
const FILES = {
  "": [fsEntry("memory", "dir"), fsEntry("skills", "dir"), fsEntry("AGENTS.md", "file", 980, 60 * 24 * 3), fsEntry("IDENTITY.md", "file", 142, 60 * 24 * 3), fsEntry("SOUL.md", "file", 2100, 60 * 24 * 9), fsEntry("avatar.png", "file", 48_000, 60 * 24 * 20), fsEntry("openclaw.json", "file", 640, 60 * 5), fsEntry("sessions.db", "file", 2_400_000, 1)],
  memory: [fsEntry("memory/2026-10-18.md", "file", 512, 60 * 20)],
  skills: [],
};
const FILE_TEXT = {
  "IDENTITY.md": "# IDENTITY\n\nname: aster\nhome: hotel\npurpose: personal\n\nI keep Robin's notes, reminders and day plans.\n",
  "AGENTS.md": "# AGENTS\n\nRead SOUL.md first.\n",
  "openclaw.json": '{\n  "gateway": { "port": 18789 },\n  "mode": "ask"\n}\n',
};
const CHANGESETS = {
  dirty: {
    repo: { branch: "main", head: "abc1234", detached: false },
    base: { ref: "origin/main", sha: "def5678", reason: "upstream" },
    uncommitted: { files: [
      { path: "README.md", oldPath: null, status: "modified", insertions: 6, deletions: 3, binary: false },
      { path: "notes/plan.md", oldPath: null, status: "untracked", insertions: null, deletions: null, binary: false },
    ], insertions: 6, deletions: 3 },
    committed: { files: [{ path: "docs/setup.md", oldPath: "SETUP.md", status: "renamed", insertions: 2, deletions: 1, binary: false }],
      insertions: 2, deletions: 1, commits: [
        { sha: "a41c9e2", shortSha: "a41c9e2", subject: "Add setup notes", author: "aster", committedAt: ago(60) },
        { sha: "7be0d13", shortSha: "7be0d13", subject: "Fix typo in README", author: "aster", committedAt: ago(90) },
      ] },
    truncatedFiles: false,
  },
};
CHANGESETS.clean = { ...CHANGESETS.dirty, uncommitted: { files: [], insertions: 0, deletions: 0 }, committed: { files: [], insertions: 0, deletions: 0, commits: [] } };
const PATCH = "@@ -1,5 +1,8 @@\n # aster\n-Notes for the foxtrot.\n+Notes for the foxtrot, kept by aster.\n+\n+See docs/setup.md to get started.\n";
const CLEANUP = { items: [
  { path: "/home/agents/aster/node_modules/.cache", size: 640_000_000, kind: "cache" },
  { path: "/home/agents/aster/.claude/todos", size: 12_000_000, kind: "session" },
  { path: "/home/agents/aster/dist", size: 48_000_000, kind: "build" },
], totalBytes: 700_000_000 };
const STATION_ACTIVITY = [
  { id: "sa1", userId: "u_robin", stationId: "st_aster", verb: "fs.write", paramsSummary: { path: "README.md" }, result: "ok", error: null, createdAt: ago(0.2) },
  { id: "sa2", userId: "u_robin", stationId: "st_aster", verb: "terminal.open", paramsSummary: { cols: 120, rows: 32 }, result: "ok", error: null, createdAt: ago(3) },
  { id: "sa3", userId: "u_robin", stationId: "st_aster", verb: "lifecycle", paramsSummary: { action: "restart" }, result: "error", error: "the gateway did not come back within 30s", createdAt: ago(120) },
];
const SKILLS = { stationKey: "openclaw:aster", harness: "openclaw", observedAt: ago(1), skills: [], plugins: [],
  coverage: { complete: true, roots: [{ path: "/home/agents/aster/skills", scope: "workspace", status: "scanned" }], limitations: [] }, issues: [] };
const MCP = { stationId: "st_aster", stationKey: "openclaw:aster", displayName: "aster", harness: "openclaw", eligible: true, declared: true, serving: true, state: "on" };
// A short fake PTY stream: a prompt, a command, its output, a fresh prompt (ANSI colours from the vibe).
const PTY = "\x1b[32master@alpha\x1b[0m:\x1b[34m~/workspace\x1b[0m$ git status --short\r\n M README.md\r\n?? notes/plan.md\r\n\x1b[32master@alpha\x1b[0m:\x1b[34m~/workspace\x1b[0m$ ";

const USER = { id: "u_robin", email: "robin@example.com", name: "Robin Example", image: null, role: "admin", emailVerified: true, createdAt: ago(1e5), updatedAt: ago(1e5) };

function answer(o, path, query = new URLSearchParams()) {
  const { STATE, SIGNED_OUT, CHANGES, ACTIVITY_STATE, CHAT, HEALTH } = o;
  if (path === "/health") return { status: "ok" };
  if (path === "/public/org-plane") return null; // 404: no plane, so the session comes from get-session
  if (path === "/api/auth/get-session" && SIGNED_OUT) return null;
  if (path === "/api/auth/signup-status") return { enabled: false, message: null };
  if (STATE === "empty" && FLEET_READ.test(path)) {
    if (path === "/api/fleet/agents") return { stats: { nodes: { total: 0, online: 0 }, agents: { total: 0 }, updatesAvailable: 0, running: 0 }, agents: [] };
    if (path === "/api/fleet/stats") return { nodes: { total: 0, online: 0 }, agents: { total: 0 }, updatesAvailable: 0, running: 0 };
    if (path === "/api/admin/principals") return { principals: [] };
    return [];
  }
  if (path === "/api/auth/get-session") return { user: USER, session: { id: "s1", userId: USER.id, expiresAt: ago(-60 * 24) } };
  if (path === "/api/me") return { id: USER.id, email: USER.email, isAdmin: true };
  if (path === "/api/fleet/agents") return { stats: STATS, agents: AGENTS };
  if (path === "/api/fleet/stats") return STATS;
  if (path === "/api/nodes") return NODES;
  if (path === "/api/runtimes") return RUNTIMES;
  if (path === "/api/runtimes/providers") return [];
  if (path === "/api/activity") return ACTIVITY;
  if (path === "/api/admin/principals")
    return { principals: AGENTS.map((a) => ({ id: `p_${a.agentName}`, kind: "agent", handle: a.agentName, displayName: a.agentName, userId: null, suspendedAt: null })) };
  if (path === "/api/admin/stats") return { stats: { totalUsers: 2, adminUsers: 1, bannedUsers: 0, totalSandboxes: 0, runningSandboxes: 0, usersThisWeek: 1 } };
  if (path === "/api/admin/users") return { users: ADMIN_USERS, total: ADMIN_USERS.length };
  const au = path.match(/^\/api\/admin\/users\/([^/]+)$/);
  if (au) return ADMIN_USERS.find((u) => u.id === au[1]) ? { user: ADMIN_USERS.find((u) => u.id === au[1]) } : null;
  if (path === "/api/admin/settings/signup") return { enabled: false };
  if (path === "/api/admin/bridge/agents") return { agents: BRIDGE };
  if (path === "/api/admin/settings/speech")
    return { enabled: true, url: "http://speech:8841", defaultVoice: "", mode: "on-voice", maxChars: 1200, hasApiKey: true, source: "env" };
  if (path === "/api/admin/settings/transcription")
    return { enabled: true, url: "http://transcriber:8840", model: "large-v3-turbo", maxSeconds: 120, hasApiKey: false, source: "settings" };
  if (/^\/api\/stations\/[^/]+\/files$/.test(path)) return FILES[query.get("path") ?? ""] ?? [];
  if (/^\/api\/stations\/[^/]+\/changeset\/status$/.test(path)) return CHANGESETS[CHANGES] ?? CHANGESETS.dirty;
  if (/^\/api\/stations\/[^/]+\/changeset\/diff$/.test(path)) return { content: PATCH, truncated: false, binary: false };
  if (/^\/api\/stations\/[^/]+\/cleanup\/plan$/.test(path)) return CLEANUP;
  if (/^\/api\/stations\/[^/]+\/activity$/.test(path)) return ACTIVITY_STATE === "empty" ? [] : STATION_ACTIVITY;
  if (/^\/api\/stations\/[^/]+\/skills\/inventory$/.test(path)) return SKILLS;
  if (/^\/api\/stations\/[^/]+\/mcp-proxy$/.test(path)) return MCP;
  if (/^\/api\/stations\/[^/]+\/acp\/sessions$/.test(path)) return CHAT === "none" ? [] : [session(CHAT)];
  // The session's own page (/sessions/as_1 and its transcript); any other id is the hub's 404.
  const own = path.match(/^\/api\/acp\/sessions\/([^/]+)(\/events)?$/);
  if (own) {
    if (own[1] !== "as_1" || CHAT === "none") return null;
    if (own[2]) return { sessionId: "as_1", events: events(CHAT), nextAfter: null };
    const a = AGENTS.find((x) => x.stationId === session(CHAT).stationId);
    const st = station(a);
    return {
      session: session(CHAT),
      station: { id: st.id, name: st.displayName, harness: st.harness, nodeId: st.nodeId, capabilities: st.capabilities },
      node: { id: byId[a.nodeId].id, name: byId[a.nodeId].name },
    };
  }
  if (/^\/api\/stations\/[^/]+\/health$/.test(path)) return HEALTHS[HEALTH] ?? HEALTHS.running;
  if (/^\/api\/stations\/[^/]+\/transcription$/.test(path)) return TRANSCRIPTION;
  if (/^\/api\/stations\/[^/]+\/speech$/.test(path)) return SPEECH;
  if (path === "/api/speech/voices") return { voices: [], default: null, aliases: {} };
  if (/^\/api\/admin\/stations\/[^/]+\/setup$/.test(path))
    return { principalId: "p_aster", matrix: { status: "provisioned", address: "@agent_aster:id.agentpod.dev", roomId: "!room:id.agentpod.dev", mode: "bridge" } };
  if (path === "/api/admin/grants")
    return { enforced: true, grants: [{ principalId: "p_robin", mayDispatch: ["p_aster"], mayGrantReach: [] }] };
  if (path === "/api/auth/token") return {}; // no minted token: the grant check reads as permitted
  if (path === "/api/auth/devices") return { devices: [] };
  if (/^\/api\/nodes\/[^/]+\/posture\/scan$/.test(path))
    return { hostname: "alpha", stations: 2, grade: "B", findings: [] };
  const det = path.match(/^\/api\/nodes\/([^/]+)\/detected$/);
  if (det) return detected(det[1]);
  const st = path.match(/^\/api\/nodes\/([^/]+)\/stations$/);
  if (st) return AGENTS.filter((a) => a.nodeId === st[1]).map(station);
  const one = path.match(/^\/api\/nodes\/([^/]+)$/);
  if (one) return byId[one[1]] ?? null;
  return undefined;
}

// ---- the admin area (a hub without the account plane) ----
const ADMIN_USERS = [
  { id: "u_robin", email: "robin@example.com", name: "Robin", role: "admin", banned: false, bannedReason: null, bannedAt: null, emailVerified: true, image: null, createdAt: "2026-06-29T00:00:00Z", updatedAt: "2026-06-29T00:00:00Z", sandboxCount: 0, runningSandboxCount: 0 },
  { id: "u_one", email: "u1@x.test", name: "User One", role: "user", banned: false, bannedReason: null, bannedAt: null, emailVerified: true, image: null, createdAt: "2026-10-14T00:00:00Z", updatedAt: "2026-10-14T00:00:00Z", sandboxCount: 0, runningSandboxCount: 0 },
];
const BRIDGE = [
  { key: "coder-elm", boardId: "brd_0a1b2c3d4e5f6a7b", stationId: "st_elm", stationName: "elm", hubUserId: "u_robin", mode: "accept-edits", permissionWaitMs: null, maxConcurrency: null, profileKey: null, enabled: true, hasToken: true, hasMcpToken: true, createdAt: "2026-10-01T00:00:00Z" },
  { key: "writer-jasmine", boardId: "brd_0a1b2c3d4e5f6a7b", stationId: "st_jasmine", stationName: "jasmine", hubUserId: "u_robin", mode: "full-auto", permissionWaitMs: null, maxConcurrency: null, profileKey: null, enabled: false, hasToken: true, hasMcpToken: false, createdAt: "2026-10-02T00:00:00Z" },
];
const PLANE_OWNED = /^\/api\/admin\/(users|grants|settings\/signup)/;

export const opts = (o = {}) => ({
  STATE: o.state ?? "populated", SIGNED_OUT: !!o.signedOut, CHAT: o.chat ?? "live", HEALTH: o.health ?? "running",
  CHANGES: o.changes ?? "dirty", ACTIVITY_STATE: o.activity ?? "rows", ADMIN: o.admin ?? "legacy",
});

/** Answers the page's hub traffic; paths it does not know are added to `unknown` and answered 404. */
export async function stubPage(page, origin, raw = {}, unknown = new Set()) {
  const o = opts(raw);
  const { STATE, CHAT, CHANGES, ACTIVITY_STATE, HEALTH, ADMIN } = o;
        await page.route("**/*", (route) => {
          const url = new URL(route.request().url());
          if (url.origin === origin) return route.continue();
          if (url.origin !== HUB) return route.abort();
          if (STATE === "loading" && FLEET_READ.test(url.pathname)) return; // never answered
          if (/^\/api\/stations\/[^/]+\/logs$/.test(url.pathname))
            return route.fulfill({
              status: 200,
              headers: { "content-type": "text/event-stream" },
              body: LOG_LINES.map((l) => `data: ${l}\n\n`).join(""),
            });
          if (/^\/api\/stations\/[^/]+\/file$/.test(url.pathname)) {
            const text = FILE_TEXT[url.searchParams.get("path") ?? ""];
            return text === undefined ? route.fulfill({ status: 404, json: { error: "not found" } })
              : route.fulfill({ status: 200, headers: { "content-type": "text/plain" }, body: text });
          }
          if (CHANGES === "error" && /\/changeset\/status$/.test(url.pathname))
            return route.fulfill({ status: 500, json: { error: "The hub hit an internal error. Try again in a moment." } });
          if (ACTIVITY_STATE === "error" && /^\/api\/stations\/[^/]+\/activity$/.test(url.pathname))
            return route.fulfill({ status: 500, json: { error: "Couldn't load activity." } });
          if (HEALTH === "error" && /^\/api\/stations\/[^/]+\/health$/.test(url.pathname))
            return route.fulfill({ status: 502, json: { error: "The node did not answer." } });
          if (ADMIN === "plane" && PLANE_OWNED.test(url.pathname))
            return route.fulfill({ status: 410, json: { error: "managed_by_org_plane", url: "https://accounts.superjackfruit.com/members" } });
          if (url.pathname === "/api/admin/stats") {
            if (ADMIN === "denied") return route.fulfill({ status: 403, json: { error: "Forbidden" } });
            if (ADMIN === "500") return route.fulfill({ status: 500, json: {} });
            if (ADMIN === "offline") return route.abort("internetdisconnected");
          }
          if (STATE === "error" && FLEET_READ.test(url.pathname))
            return route.fulfill({ status: 500, json: { error: "The hub could not read the fleet." } });
          const body = answer(o, url.pathname, url.searchParams);
          if (body === undefined) {
            unknown.add(url.pathname);
            return route.fulfill({ status: 404, json: { error: "not stubbed" } });
          }
          if (body === null) return route.fulfill({ status: 404, json: { error: "not found" } });
          return route.fulfill({ status: 200, json: body });
        });
        // The session's socket: on subscribe, replay the transcript, then stay open.
        await page.routeWebSocket(/\/api\/acp\/sessions\/[^/]+\/ws/, (ws) => {
          ws.onMessage(() => {
            ws.send(JSON.stringify({ t: "session", session: session(CHAT) }));
            for (const event of events(CHAT)) ws.send(JSON.stringify({ t: "event", event }));
            ws.send(JSON.stringify({ t: "replay-done", lastSeq: 6 }));
          });
        });
        // The terminal's socket: replay a short PTY stream, then stay open.
        await page.routeWebSocket(/\/api\/stations\/[^/]+\/terminal/, (ws) => {
          ws.send(JSON.stringify({ t: "data", data: Buffer.from(PTY, "utf8").toString("base64") }));
          ws.onMessage(() => {});
        });
}

// ---- a tiny static server with the SPA fallback ----
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json" };
export async function serve() {
  if (!existsSync(join(BUILD, "index.html"))) throw new Error(`No build at ${BUILD}: run PUBLIC_HUB_URL=${HUB} pnpm build first.`);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    let file = join(BUILD, decodeURIComponent(url.pathname));
    if (!file.startsWith(BUILD)) return res.writeHead(403).end();
    try {
      if ((await stat(file)).isDirectory()) file = join(file, "index.html");
    } catch {
      file = join(BUILD, "index.html");
    }
    try {
      const body = await readFile(file);
      res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

/** playwright-core finds its own revision in the Playwright cache; PLAYWRIGHT_CHROMIUM overrides. */
export const chromiumPath = () => process.env.PLAYWRIGHT_CHROMIUM || undefined;
