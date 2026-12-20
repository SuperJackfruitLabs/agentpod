# AgentPod — Operator Guide

Day-2 operations: enrolling nodes, adopting stations, driving capability panels, and provisioning runtimes.

> **Sign-in is the organization plane's.** People, their accounts and service principals are made and managed at the plane; the hub's own sign-up, sessions and token issuer were removed after the P4 cutover (§11). Who operates the hub is the owners and admins of the workspace that owns its service credential, plus anyone listed in the optional `HUB_OPERATORS`; who administers a workspace is its role at the plane (§11).

---

## 1. Enroll a node

A **node** is any host running the AgentPod node-agent — a VPS, a laptop, a provisioned container. The node-agent dials *out* to the hub over WSS; no inbound ports are required.

### Option A — curl installer (recommended — no Go / no repo needed)

On the target host (Linux or macOS):

```bash
curl -fsSL https://github.com/rakeshgangwar/agentpod/releases/latest/download/install.sh \
  | sudo bash -s -- https://hub.<your-domain> <enrollment-token-from-console>
```

**How Linux picks the mode under `sudo`.** A system install runs the node as root, and root only sees harnesses in `/root` and root's `PATH` — on a personal machine, where `claude`, `codex`, `hermes` … live under your home, the node would report zero stations. So, with no mode flag, the installer downloads the node binary, runs its `apn detect` as root and as `$SUDO_USER`, and:

- **user mode** if `$SUDO_USER` has harnesses and root has none — it re-execs as `$SUDO_USER` (like macOS), installs into `~/.local/bin`, registers a `systemd --user` service, and runs `loginctl enable-linger $SUDO_USER` so the service survives logout and starts at boot;
- **system mode** otherwise — root has harnesses, or nobody does (a server), or you ran it as root directly.
- A host that **already has a system install** (`/etc/systemd/system/agentpod-node.service`) stays in system mode; a running node is never migrated silently.

It prints one line saying which mode it chose and why, e.g. `==> Install mode: user — alice has 2 harness(es) and root has none; pass --system to install as root instead`. Override with **`--system`** (force system-wide: binary in `/usr/local/bin`, root's config, systemd unit) or **`--user`**. Enrollment runs exactly once, in the chosen mode (the token is single-use). A side "has harnesses" if `apn detect` reports a station **or** any harness home dir or binary the node's descriptors use is present (`~/.claude`, `~/.codex`, `~/.hermes`, `~/.openclaw`, `~/.local/share/{opencode,kilo,muse}`, `~/.pi/agent`, or a harness binary in `~/.local/bin`, `~/.npm-global/bin`, `~/bin`), so a fresh Claude Code install with no projects yet still counts. The binary downloaded for this check is the one installed; there is no second download.

**Rootless** — for key-only hosts where the login user has no `sudo` password. Pass `--user`; it installs into `~/.local/bin`, enrolls as you, then runs `apn service install` (systemd `--user` on Linux) — falling back to run instructions (`apn run` / `tmux`) if no user service manager is available:

```bash
curl -fsSL https://github.com/rakeshgangwar/agentpod/releases/latest/download/install.sh \
  | bash -s -- --user https://hub.<your-domain> <enrollment-token-from-console>
```
(If not root and `sudo` is absent, the installer auto-falls back to this rootless mode. For a `systemd --user` service to survive logout/reboot, run `sudo loginctl enable-linger <user>` once.)

**macOS** — the same one-liner (with or without `sudo`/`--user`) always installs rootless: binary in `~/.local/bin`, enrolled as the invoking user, service registered via `apn service install` as a per-user LaunchAgent (label `dev.agentpod.node`). The `curl | sudo bash` form above re-execs itself as `$SUDO_USER` automatically, piped invocation included.

Manage the service with the `apn` verbs, on either platform:

```bash
apn status              # installed / running / hub reachability
apn logs -f             # follow service logs
apn restart             # restart in place
apn stop                # stop and disable (sticky — survives reboot until `apn start`)
apn start                # re-enable and start
apn service uninstall   # stop, disable, and remove the service
```

A LaunchAgent only runs while you're logged in — system sleep suspends it, and the node shows offline until wake (by design).

The installer downloads the prebuilt binary for your platform (linux/darwin × amd64/arm64) from the latest GitHub Release, then — for a **system-wide Linux install** (chosen as above, or forced with `--system`):
1. Installs it to `/usr/local/bin/agentpod-node`.
2. Runs `agentpod-node enroll --hub <HUB_URL> --token <TOKEN>` — writes config to `/root/.config/agentpod-node/config.json`.
3. Runs `apn service install`, which installs and enables the systemd unit `agentpod-node.service`.

(Rootless and macOS installs use the different paths and service mechanism described above instead.)

A system-wide install runs the node as root, so the hub's terminal and file writes are **off** on it until the node's owner allows them: add `"terminal": true` and/or `"fileWrites": true` to `/root/.config/agentpod-node/config.json` and run `apn restart`. Until then the node does not advertise the `terminal` and `fs.write` capabilities, the console does not offer the terminal or file editing for its stations, and reads, logs, health, lifecycle and chat work as before. A rootless or macOS install has both on unless its config says `false`.

The installer is idempotent: re-running upgrades the binary, re-enrolls, and re-installs the service. Binaries are published on every `v*` tag by the release workflow (`.github/workflows/release.yml`, `deploy/release/build.sh`).

> **Under the hood:** the `apn` verbs wrap the native service manager — on Linux, `systemctl [--user] status|restart|stop|start|enable|disable agentpod-node` + `journalctl [--user-unit|-u] agentpod-node -f`; on macOS, `launchctl print/kickstart/bootout gui/$(id -u)/dev.agentpod.node` + `tail -f ~/Library/Logs/agentpod-node.log`. Reach for the raw commands only when diagnosing the service manager itself — `apn status` / `apn logs` / `apn restart` are the day-to-day path.

### Option A′ — from a repo checkout (build from source)

If you have the repo checked out and Go available:

```bash
sudo bash /path/to/agentpod/apps/node-agent/scripts/install-node-agent.sh \
    https://hub.<your-domain> \
    <enrollment-token-from-console>
```

This script resolves or builds the `agentpod-node` binary locally before installing. Idempotent.

### Option B — manual enroll + run

> The installers also create a short alias **`apn`** → `agentpod-node`, so `apn run`, `apn enroll`, etc. work interchangeably with the full name.

```bash
# 1. Enroll once (writes config):
apn enroll --hub https://hub.<your-domain> --token <TOKEN>

# 2. Run (reads config automatically):
apn run
# Or, let apn manage it as a persistent service (systemd on Linux, LaunchAgent on macOS):
#   apn service install
```

### Verify enrollment

```bash
apn status
apn logs -f
# Expected: "connecting to https://hub.<your-domain> as <nodeId>"
#   (cmd/agentpod-node/run.go — this is the only line the agent prints at connect time)
```

In the console, navigate to **Nodes** — the enrolled host should appear with status **online**.

### Generating enrollment tokens

On the console's **Fleet** page (`/`), the header carries **Create enrollment token**; the
Cmd-K palette reaches the same thing via `/nodes?action=create-token`. Tokens are
single-use (`enrollment_tokens.used_at`) and scoped to the operator account
(`enrollment_tokens.user_id`).

---

## The fleet client

`fleet` acts on the fleet as *you*, not as a machine. It is a separate binary
from `apn`: install it on a laptop, in CI, or in an agent's workspace — anywhere
that is **not** an enrolled node.

```sh
curl -fsSL https://github.com/SuperJackfruitLabs/agentpod/releases/latest/download/install-fleet.sh | sh
fleet login
fleet nodes
```

It enrols nothing and installs no service. Its credential is a hub token in
`<UserConfigDir>/agentpod/token.json`, separate from a node's
`<UserConfigDir>/agentpod-node/config.json`, and neither binary can read the
other's — they share no code.

Removed in the release following v0.1.33: `apn fleet <verb>`. Use `fleet <verb>`.

---

## 1a. Two modes: acting as a machine, or as yourself

`apn` is the node agent, and every verb above acts on **the machine it runs on**, authenticating
as that machine with the `<nodeId>:<nodeSecret>` written by `apn enroll`. On a laptop, in CI, or
inside an agent's workspace there is nothing to act *as* — which is where `fleet`, a separate
binary, comes in.

| mode | acts as | credential |
|---|---|---|
| `apn node …` | this machine | `<nodeId>:<nodeSecret>` from the node's config |
| `fleet …` | you, or an agent | a hub token |

`apn node <verb>` is the explicit spelling; the bare forms keep working, so `apn status` and
`apn node status` are the same command and every existing runbook still reads correctly.

### Signing in

> **Since migration 0096 the hub issues no tokens** (§11). `fleet login` uses the organization
> plane's device flow (the hub's `GET /public/org-plane` says which plane); everything below about
> the hub's own authorize flow and `HUB_OAUTH_CLIENTS` describes the hub before the cutover.

```sh
fleet login          # opens a browser, stores a token
fleet whoami         # who that token says you are, and when it expires
fleet logout
```

`login` is authorization-code with PKCE against the hub, and the browser only ever performs a
top-level navigation — which is what makes it work at all, since the hub's session cookie is
`SameSite=Lax` and would not be sent on a cross-site fetch. The token is exchanged by `fleet`
itself, so it never enters a URL, your shell history, or a `Referer`.

The hub must have the CLI registered — `apn|loopback` in `HUB_OAUTH_CLIENTS`, see
[DEPLOYMENT.md](./DEPLOYMENT.md#the-oauth-client-registry). Without
it, authorize refuses, which is the correct posture for a hub that has not opted in.

Registering the CLI is enough for `fleet`, which only ever talks to the hub. It is **not**
enough for a CLI that presents the same token to another plane: `supi` is refused by
superpipeline unless `apn`'s entry also declares that plane's audience in its third field. A
bare `apn|loopback` gives the hub alone, and the symptom is a 401 from the other plane while
`fleet whoami` and `supi whoami` both look perfect — neither of them leaves the machine.

### Reading the fleet

```sh
fleet nodes
fleet agents
fleet stats
fleet activity
```

Output is the hub's own JSON, passed through rather than reformatted — a client that summarises a
payload it does not fully model silently drops the field somebody needed.

### Settings

| Variable | Meaning |
|---|---|
| `AGENTPOD_TOKEN` | A hub token, used instead of the stored one. What CI and an agent harness set. |
| `AGENTPOD_HUB` | The hub to talk to. Defaults to the hub the stored `fleet login` was made against, else `https://hub.agentpod.dev`. |
| `AGENTPOD_LOGIN_TIMEOUT` | How long `login` waits for the browser. Defaults to five minutes — right for a person, wrong for anything scripted. |
| `BROWSER` | The command `login` opens. May carry arguments. `BROWSER=none` opens nothing and leaves the printed URL as the whole interface, which is what you want over SSH. |

```sh
AGENTPOD_TOKEN=… fleet nodes
```

### The rule worth knowing

**A fleet command never falls back to the node's credential.** With no token it fails and tells
you to sign in; it does not quietly act as the machine. A node secret says *"I am this host"* and
is not an authority to operate the fleet — and since `apn` and `fleet` are separate binaries that
share no code, even run on the same machine as an enrolled node, `fleet` cannot reach the node's
credential at all.

Two failures that look alike and are not: **401 means sign in**, **403 means your principal may
not do this**. `fleet` reports them differently on purpose. In particular a hub token naming an
**agent** is refused from the operator API with 403 — agents reach the hub through its MCP
endpoint, not these verbs.

## 1b. Service principals

> **Since migration 0096 service principals are the organization plane's** (§11): created with
> the plane's `scripts/service.ts`, exchanged at the plane's token endpoint. The hub's
> `/api/auth/service-token` and `/api/admin/service-principals` answer 410. What follows describes
> the hub before the cutover; the scopes are unchanged.

A service principal is a program with no person behind it. It holds a `svc_…:<secret>`
credential, exchanges it at `POST /api/auth/service-token` for a five-minute token, and its grant
holds scopes only, never dispatch or reach. Three scopes exist:

- `evidence:read` — read run evidence from the hub and superpipeline (superwitness reads this way);
- `runs:write` — report runs to superwitness's run registry. The hub mints it and no hub route
  honours it; superwitness checks it.
- `transcripts:read` — read a session's transcript (prompts, messages, tool inputs and outputs,
  redacted) from the hub's evidence routes. It does not include `evidence:read`, and
  `evidence:read` does not include it.

The token's audiences are its client's, from `HUB_OAUTH_CLIENTS` (edit them with estate's
`bin/hub-audiences`, never by hand). Give a service only the planes it calls: superpipeline's run
reporter is `superpipeline-run-reporter|urn:ietf:wg:oauth:2.0:oob|https://app.superwitness.dev`,
with no hub and no superpipeline audience (while superwitness moves to that URL it also lists
`http://delta:8790`). Create it and hand its credential to the Worker without printing it:

```sh
fleet principals add-service superpipeline-run-reporter --client superpipeline-run-reporter --scope runs:write \
  | bin/deliver-service-credential --expect-scope runs:write --expect-aud https://app.superwitness.dev \
      -- wrangler secret put SUPERWITNESS_REPORTER_CREDENTIAL --name superpipeline-api
```

(`bin/deliver-service-credential` is in the estate repository.)

Setting up superwitness itself (`evidence:read`):

1. Register its client, so its tokens may be spent at the hub and at superpipeline — in
   `/etc/agentpod/hub.env`, append to `HUB_OAUTH_CLIENTS`:
   `superwitness|urn:ietf:wg:oauth:2.0:oob|https://hub.agentpod.dev,https://app.superpipeline.dev`
   (the URN redirect marks this client as not intended for the browser flow). Restart the hub.
2. Create it — the secret is printed once:
   ```sh
   fleet principals add-service superwitness --client superwitness --scope evidence:read
   ```
3. Put `credential.id` in the service's `SW_HUB_CLIENT_ID` and `credential.secret` in the file
   `SW_HUB_CLIENT_SECRET_FILE` names (mode 0600).
4. Rotate with an overlap, so the service always holds a credential that works:
   1. Add a second credential beside the live one — its secret is printed once (the principal id
      is the `principalId` from step 2, or find it with `fleet principals list`):
      ```sh
      fleet principals add-credential prn_… --client superwitness
      ```
   2. Switch the consumer: put the new `credential.id` in `SW_HUB_CLIENT_ID`, write the new
      `credential.secret` to the `SW_HUB_CLIENT_SECRET_FILE` file, and restart the service.
   3. Revoke the old one: `fleet principals revoke-credential svc_…` (the OLD id). It is refused
      at the exchange at once; tokens already minted from it expire within five minutes.

   After a leak, revoke first and then add: the service is down for the gap, which is the point.

`fleet grants set` on a service principal keeps its scopes: a grant write that does not mention
`scopes` leaves them as stored.

### Transcripts

`GET /api/evidence/sessions/:sessionId/transcript` (and `…/transcript/items/:seqFrom`) return what a
session said — prompts, messages, reasoning, tool inputs and outputs, permissions — for a principal
whose grant holds `transcripts:read`. `evidence:read` is not enough, and `transcripts:read` grants
nothing else. Another tenant's session answers 404.

- **Redaction.** Every string is redacted before it leaves: this hub's own secrets (exact values,
  12+ characters), common credential formats (including `redis://:password@…` URLs), the value of
  an environment assignment to a credential-named variable (`export AWS_SECRET_ACCESS_KEY=…`
  keeps the name), the whole value of credential-named JSON keys (`password`, `token`, `api_key`,
  `access_key`, `authorization`, `cookie`, `session_id`, and camelCase ones such as `accessToken`,
  `clientSecret`, `dbPassword`, …) and the operator's rules (`HUB_REDACTION_RULES_FILE`, see
  `docs/DEPLOYMENT.md`). A hit reads `[redacted:<rule>]`.
  Stored events are never changed. Pages cut each field at 16 KiB; one item can be read whole up
  to 1 MiB (`?full=1`), else 413.
- **Audit.** Every read writes a `station_audit` row with verb `evidence.transcript.read`: the
  caller's principal, the session, the range, the item and redaction counts, `full`, the item's
  seq (`item_seq`) on an item read, and
  `on_behalf_of` when the caller named the person it acts for (`X-On-Behalf-Of: prn_…`). Never content.
- **Granting it** keeps the grant's other scopes, because `fleet grants set` replaces `scopes` when
  the document names them:

  ```sh
  fleet grants show prn_… | jq '.grant | .scopes = ((.scopes + ["transcripts:read"]) | unique)' \
    | fleet grants set prn_… --file -
  ```

## 2. Adopt stations

After a node connects, AgentPod runs its harness descriptors to detect runtimes on the host. Each detected runtime appears as a **station** (what the design calls a cubicle) in the console's station list.

**Detect → Register → Assign:**

1. Open the node in the console. Discovered workspaces appear in its station list.
2. As an administrator, click **Add agent**. Review a new identity or select an unassigned identity, then explicitly choose whether your account should gain dispatch access. Existing permissions stay unchanged; setup never moves an occupied identity.
3. **Complete setup** registers the workspace, assigns its identity, and provisions or reuses its Matrix room when the bridge is configured. A Matrix failure keeps the assignment: use **Retry Matrix setup**. Native harness Matrix client adoption, where required, remains a separate step in the identity panel.
4. Existing unoccupied stations expose **Assign agent**. **Register workspace only (advanced)** and **Register all workspaces** deliberately leave workspaces unoccupied. Non-administrators can register workspaces but cannot assign identities or grant dispatch access.

An administrator can use **Remove station** in the station detail panel to unregister it. This does not stop processes, delete workspace files or installed skills, delete the agent identity, or revoke existing grants. It does delete station skill-operation history and Matrix routing records; homeserver messages remain. Re-registering does not restore deleted records.

Implementation: `apps/hub/src/routes/station-setup.ts` and
`apps/console/src/lib/components/stations/StationSetup.svelte`. Setup uses a durable
request receipt so a response-loss retry cannot create a second identity or restore a
subsequently revoked grant. Deploy the hub (including migration `0070_station_setup`)
before the console. No node-agent release is required.

Stations are discovered per harness:

| Harness | Discovery mechanism |
|---------|-------------------|
| **Hermes** | Reads `~/.hermes/profiles/` + `hermes profile` output |
| **OpenClaw** | Reads `~/.openclaw/agents/` |
| **Claude Code** | Project paths read from `~/.claude.json` (fallback: `~/.claude/projects/` enumeration) |
| **Codex** | Project paths read from the `[projects."<path>"]` tables in `~/.codex/config.toml` |
| **OpenCode** | Worktree paths read from `opencode.db` (fallback: project dir enumeration) |
| **Pi** | Workspace dirs under `~/.pi/agent/sessions/`, plus `/workspace` when it exists (the path Fly and Modal images mount) |

Every descriptor lives in `apps/node-agent/internal/descriptor/` and each one's discovery
paths are in its file header. That is the place to check when this table and a host disagree.

---

## 3. Drive a station

Click a station to open its capability panels. Available panels depend on which capabilities the harness descriptor advertises for that station. The capability vocabulary is
`Capability` in `packages/contract/src/station.ts`: `inventory`, `health`, `logs`,
`fs.read`, `fs.write`, `terminal`, `lifecycle`, `cleanup`, `acp`, `changeset`. Which of
those a given harness advertises is the `caps := []string{…}` literal in its descriptor —
`lifecycle` only for Hermes and OpenClaw, `acp` only when the whole chat chain resolves.

### Health

Shows the fields of `StationHealth` (`packages/contract/src/station.ts`): running · pid ·
CPU % · memory bytes · disk bytes · uptime · last activity · a free-text note. Refreshes
automatically; click the refresh icon to force a poll.

### Logs

Live-tailing log stream from the runtime. The descriptor uses the harness's native log source (e.g. `hermes logs`, `~/.openclaw/logs/`, process stdout).

- **Tail** — streams new lines as they arrive.
- **History** — scrolls back through buffered lines.
- Logs are streamed over the node tunnel as framed messages; no polling.

### Terminal

An interactive PTY shell **started in** the station's workspace root. The node-agent keeps
the session alive across console/network disconnects (`internal/terminal`) — reconnecting
re-attaches the existing session with its running command and scrollback intact.

> **The shell is not confined.** It is the host user's `$SHELL` with `cmd.Dir` set to the
> workspace (`internal/terminal/session.go`); the `safeJoin` containment used by the
> filesystem verbs is not applied to the PTY, and `cd ..` works. Anyone you give a Terminal
> tab has that node-agent user's full access to the host. This paragraph used to promise a
> path jail that has never existed — treat the Terminal capability as shell access, and
> scope who can reach a station accordingly.

### Files

A file browser for the station's workspace. The write verbs are exactly the four routes in
`apps/hub/src/routes/station-writes.ts`: `fs/write`, `fs/mkdir`, `fs/move`, `fs/delete`
(plus read/list over the read path). **There is no upload and no download.**

Every write is recorded in the station's audit log (`station_audit`), which the console
shows as the station's Activity tab — not the fleet-wide `/activity` feed.

### Config

Read and edit the station's known config files (e.g. `~/.hermes/config.yaml`,
`~/.openclaw/openclaw.json`, `.claude/settings.json`). A write goes through the ordinary
`fs/write` verb with `backup: true`, so the node keeps a timestamped copy beside the file
and the console shows a diff before you commit the change.

> Two things this panel does **not** do, despite having claimed both for a long time: there
> is no clobber detection (a file changed on the host since you opened it is overwritten
> without a word), and there is no Restore button — the backup path is printed as text and
> restoring it is a manual step on the node. No descriptor advertises a `config` capability
> either; the panel is gated on `fs.read`/`fs.write` like the file browser.

### Lifecycle

Start / stop / restart the station's runtime. Behaviour is harness-specific:

On a host, only Hermes and OpenClaw advertise `lifecycle`; on every other harness the panel
does not appear at all. The one exception is a provisioned OpenCode container, whose entrypoint
sets `AGENTPOD_OPENCODE_SUPERVISED=1` and runs a supervised `opencode serve` that Stop and Start
control.

| Harness | Lifecycle mechanism |
|---------|-------------------|
| Hermes | Per-profile process, started **detached** as `hermes -p <name> gateway run --replace` — via `systemd-run --collect --quiet` where available, precisely so it escapes the node-agent's own cgroup and survives `apn restart` (`internal/descriptor/hermes/hermes.go`) |
| OpenClaw | User systemd unit (`openclaw-gateway.service`) |
| Salaam / Claude Code / Codex / OpenCode / Pi / Muse Code / Kilo | No persistent process the node manages — `lifecycle` is not advertised, so there is no panel (OpenCode: except in a provisioned container, above) |

### OpenClaw agent sessions (ACP)

Stations advertising the `acp` capability get a **Chat** tab — a real conversation with the agent, driven over the Agent Client Protocol. For OpenClaw the node-agent spawns `openclaw acp`, which is a **bridge to the OpenClaw Gateway**, not a standalone runtime.

Prerequisites:

- **OpenClaw ≥ 2026.1.20** on the node (that release added the `acp` subcommand).
- **The `openclaw` binary must be findable.** The node-agent resolves it, in order: the `openclawBinary` config key (used verbatim) → `PATH` → the well-known install paths `~/.local/share/pnpm/openclaw`, `~/.local/bin/openclaw`, `/usr/local/bin/openclaw`, `/usr/bin/openclaw`, `/opt/homebrew/bin/openclaw` (first one that exists and is executable; symlink shims are followed). If none resolves, opening a session fails immediately with `Couldn't start the agent process — openclaw: couldn't find the openclaw binary on this node — set openclawBinary in the node config`.
- **The OpenClaw Gateway must be running.** The bridge dials it over WebSocket. If no Gateway is running on the node and no remote URL is configured, opening a session fails immediately with `Couldn't start the agent process — openclaw: the OpenClaw gateway isn't running on this node — start it before opening a session` rather than hanging until the handshake times out. (When both the binary and the Gateway are missing, the binary is reported first — nothing can start without it.)

> **PATH gotcha — systemd user service.** The node-agent usually runs as a `systemctl --user` unit whose `Environment=` is empty, so it inherits systemd's minimal default `PATH` (`/usr/local/bin:/usr/bin:/bin` and friends). A **pnpm or npm-global install** of openclaw lives under `~/.local/share/pnpm` or `~/.local/bin` — invisible to that `PATH`, even though `openclaw` works fine in your interactive shell. That is why the well-known paths are probed; if your install is somewhere else again, set `openclawBinary` to the absolute path (`which openclaw` in a login shell tells you which) and `apn restart`.

A default local install needs **no configuration** — openclaw resolves the Gateway URL and credentials from its own config. Four optional node config keys override that (`~/.config/agentpod-node/config.json`, or `~/Library/Application Support/agentpod-node/config.json` on macOS):

```json
{
  "openclawBinary": "/home/openclaw/.local/share/pnpm/openclaw",
  "openclawGatewayUrl": "wss://gateway.internal:18789",
  "openclawTokenFile": "/etc/agentpod/openclaw.token",
  "openclawSessionLabel": "console"
}
```

| Key | Flag | Meaning |
|-----|------|---------|
| `openclawBinary` | `argv[0]` | Absolute path to the `openclaw` executable. Used verbatim, skipping `PATH` and the well-known-path probe. |
| `openclawGatewayUrl` | `--url` | Point at a remote Gateway. When set, the local Gateway check is skipped. |
| `openclawTokenFile` | `--token-file` | **Path to a file** containing the Gateway token. |
| `openclawSessionLabel` | `--session` | Session component of the OpenClaw session key; default `main`. |

The token is always passed as a **file path, never inline** — argv is world-readable via `ps`, so the node-agent never emits `--token`. Keep the token file `0600` and owned by the user running the node-agent.

Work is addressed by OpenClaw session key `agent:<name>:<label>`: the root `openclaw` station maps to `agent:main:<label>`, and a subagent station `openclaw:<agent>` maps to `agent:<agent>:<label>`. Restart the node-agent (`apn restart`) after changing any of these keys.

### Claude Code agent sessions (ACP)

Claude Code has **no ACP mode of its own**. Its stations get a **Chat** tab via an external adapter, [`@agentclientprotocol/claude-agent-acp`](https://www.npmjs.com/package/@agentclientprotocol/claude-agent-acp) — a Node program that speaks ACP on stdio and drives Claude Code underneath. The node-agent runs it in the station's **project directory**, the same path the Files, Health and Cleanup tabs use.

Prerequisites:

- **Node 22 or newer** on the node. The adapter requires it. The node-agent reads `node --version` (bounded, 2s) before spawning and fails fast with `Couldn't start the agent process — claude-code: node 22+ is required by claude-agent-acp (found v20.11.1)` rather than letting the adapter crash after the session is open. Two deliberate exemptions: a node it can't find, or that won't report a version, is **not** a failure (an adapter may ship its own runtime), and the check is **skipped entirely when you set `claudeCodeAcpBinary`** — naming your own adapter means taking responsibility for the runtime it uses, which may be one it execs itself.
- **The adapter must be reachable.** Resolution order: the `claudeCodeAcpBinary` config key (used verbatim) → a `claude-agent-acp` on `PATH` → the well-known install paths `~/.local/share/pnpm/`, `~/.local/bin/`, `/usr/local/bin/`, `/usr/bin/`, `/opt/homebrew/bin/` → a version-pinned `npx -y @agentclientprotocol/claude-agent-acp@0.66.0`. If not even `npx` resolves, opening a session fails immediately with `Couldn't start the agent process — claude-code: couldn't find claude-agent-acp or npx on this node — set claudeCodeAcpBinary in the node config`.
- **Credentials come from the host.** The adapter uses the Claude Code install already on the node and whatever it is already authenticated with — the node-agent passes no API key, token or secret in argv (world-readable via `ps`) or in the environment. If `claude` isn't logged in on that host, the session won't be either.

> **The npx version is pinned on purpose.** A bare `npx -y @agentclientprotocol/claude-agent-acp` would change every node's adapter the moment a new version is published — mid-flight, with no record of which version a session ran. Installing the adapter properly (`pnpm add -g @agentclientprotocol/claude-agent-acp`) is faster to start and is preferred on a node that hosts sessions regularly; bumping the pinned fallback is a node-agent release.

> **Install skew.** The node-agent sets `CLAUDE_CODE_EXECUTABLE` to the `claude` it resolves on the node (same order: `claudeCodeBinary` → `PATH` → well-known paths). Without it the adapter drives the Claude Code build bundled with its own SDK, so the Chat tab and the Health tab would be reporting two different installs — different version, different config, different session history. When no `claude` resolves at all, the variable is left unset rather than pointed at a path that doesn't exist.

A host with node and `claude` on the service's `PATH` needs **no configuration**. Three optional keys cover the rest (`~/.config/agentpod-node/config.json`, or `~/Library/Application Support/agentpod-node/config.json` on macOS):

```json
{
  "claudeCodeAcpBinary": "/home/pod/.local/share/pnpm/claude-agent-acp",
  "claudeCodeBinary": "/home/pod/.local/bin/claude",
  "nodeBinary": "/opt/node-22/bin/node"
}
```

| Key | Effect |
|-----|--------|
| `claudeCodeAcpBinary` | `argv[0]`: absolute path to a `claude-agent-acp` executable. Used verbatim, skipping `PATH`, the well-known-path probe and the npx fallback. |
| `claudeCodeBinary` | Absolute path to the `claude` CLI, exported as `CLAUDE_CODE_EXECUTABLE`. |
| `nodeBinary` | Absolute path to a `node` runtime to use **instead of** the one on the service's `PATH`. When it satisfies Node 22 it becomes the runtime the adapter actually runs under: its directory is prepended to the session's `PATH` and its `npx` is preferred over `PATH`'s. |

**How `nodeBinary` is chosen.** It is an escape hatch for supplying a *good* runtime, never for downgrading a working one, so the node-agent uses the first of `nodeBinary` then `PATH` that satisfies Node 22:

- apt node 18 on `PATH`, `nodeBinary` → node 22: the configured one wins **for the spawn as well as the check** — `PATH`'s `npx` belongs to node 18, and `npx` finds `node` through `PATH`, so gating on one runtime and spawning under another would produce exactly the crash the gate exists to prevent.
- `PATH` → node 22, `nodeBinary` → something older or mistyped: the session runs on `PATH`'s node 22 and is **not** refused. A stale key in a config file shouldn't cost you a session that works. (A `nodeBinary` that can't report a version at all falls through to `PATH` for the same reason — a typo degrades to a check against the real runtime, not to no check.)

The same **PATH gotcha as OpenClaw** applies, and bites harder here: under a `systemctl --user` unit, an nvm- or fnm-managed node is invisible (those live under `~/.nvm/versions/...`, which is not probed) — set `nodeBinary` to the absolute path from `which node` in a login shell. Restart the node-agent (`apn restart`) after changing any of these keys.

### Codex agent sessions (ACP)

Codex has **no ACP mode of its own** either. Its stations get a **Chat** tab via [`@agentclientprotocol/codex-acp`](https://www.npmjs.com/package/@agentclientprotocol/codex-acp) — a Node program that speaks ACP on stdio and drives `codex app-server` underneath. The node-agent runs it in the station's **project directory**, the same path the Files, Health and Cleanup tabs use.

- **The adapter must be reachable.** Resolution order: the `codexAcpBinary` config key (used verbatim) → a `codex-acp` on `PATH` → the well-known install paths `~/.local/share/pnpm/`, `~/.local/bin/`, `/usr/local/bin/`, `/usr/bin/`, `/opt/homebrew/bin/` → a version-pinned `npx -y @agentclientprotocol/codex-acp@1.12.0`. If not even `npx` resolves, opening a session fails immediately with `Couldn't start the agent process — codex: couldn't find codex-acp or npx on this node — set codexAcpBinary in the node config`. The pin exists for the same reason as claude-code's, and bumping it is a node-agent release.
- **No Node version gate.** Unlike `claude-agent-acp` (which declares `node >= 22`), `codex-acp` declares **no `engines` field at all** — so the node-agent selects a runtime but never refuses a session over its version: inventing a floor the package never asked for would cost sessions on hosts it actually supports. `nodeBinary` still works exactly as it does for claude-code, with one difference that follows from the missing requirement: since there is no minimum to judge an "old" runtime against, a configured `nodeBinary` always wins the spawn (its directory is prepended to the session's `PATH` and its `npx` is preferred over `PATH`'s) rather than being stepped over in favour of a newer `PATH` node. A `nodeBinary` that can't report a version at all — a typo — still falls through to `PATH` untouched. With **no** `nodeBinary` set, no `node --version` runs at all on the Codex path: with nothing to enforce and nothing to prefer, the result couldn't change the command, and a node on a stalled mount would otherwise cost every session opening the full 2s probe timeout.
- **`NO_BROWSER=1` is always set.** It hides the browser-based ChatGPT login, which is meaningless on a headless fleet node: nobody is sitting at that host to complete an OAuth round trip, and offering the method only produces a session that hangs on auth. A live handshake against the adapter confirms the consequence — with it set, the only auth method advertised is `api-key` (`initialize` → `protocolVersion: 1`, `authMethods: ["api-key"]`, `loadSession: true`), which is what makes the service-environment key below the practical route on a fleet node.
- **`INITIAL_AGENT_MODE=agent` is always set** — the approval-seeking mode, chosen by us and never inherited from the adapter's default. This matters more than it looks: the console gives a station its **Chat** tab based on the `acp` capability alone, so every Codex project on a node gains one as soon as that node updates, and the hub's `ask` / `accept-edits` / `full-auto` modes are only a safety net *if the agent actually sends a permission request*. AgentPod **never** opts a fleet node into Codex's `agent-full-access` mode, and there is no config key to do so: an unattended host is the worst place to hand an agent unprompted write-and-execute. If you want a Codex station to act without asking, that is a decision to make per turn in the console, not a default baked into the node.

**Authentication is the node's, not AgentPod's.**

1. **API key in the SERVICE environment — the route to use.** With `NO_BROWSER=1` the adapter advertises `api-key` and nothing else, so this is what a fleet node actually authenticates with. `codex-acp` reads `CODEX_API_KEY` (preferred) or `OPENAI_API_KEY` from the environment it **inherits** from the node-agent — so put the key in the service unit, not anywhere AgentPod reads:

   ```ini
   # systemd: ~/.config/systemd/user/agentpod-node.service.d/codex.conf
   [Service]
   EnvironmentFile=/home/pod/.config/agentpod-node/codex.env   # chmod 0600, contains CODEX_API_KEY=sk-...
   ```

   On macOS, the equivalent is an `EnvironmentVariables` entry in the LaunchAgent plist — or, better, keep the key in a `0600` file referenced from a wrapper, never inline in a world-readable plist. Restart the node-agent (`apn restart`) so the new environment is inherited; a key added without a restart changes nothing.

2. **ChatGPT login.** A one-time interactive `codex login` on the node (over SSH, or via the station's own Terminal tab) writes credentials under `~/.codex/`. Note that this is *not* the method the adapter advertises under `NO_BROWSER=1`, so treat it as unproven for Chat until a live session says otherwise — and note that stored credentials belong to the node's own `codex`, which by default is **not** the Codex the adapter runs (see below).

> **There is deliberately no `codexApiKey` config key, and there never will be.** The node config feeds argv and child environments, and argv is world-readable via `ps` — a key there would be visible to every process on the host. The node-agent passes **no** key, token or secret in argv or in the environment it adds; it only ever lets the service's own environment through.

> **The adapter brings its own Codex, and by default we let it.** `codex-acp` bundles a Codex build it is known to work with (the tested 1.12.0 installation resolves Codex 0.154.0), and AgentPod deliberately does **not** point it at the node's own `codex` CLI. That is the reverse of the claude-code case, for a concrete reason: `codex-acp` drives one specific interface, `codex app-server`, and a CLI that predates it has no such subcommand — it falls into interactive mode and dies instantly on a TTY a fleet node doesn't have. The symptom, if you ever see it:
>
> ```
> Codex process has exited with code 1: Error: Device not configured (os error 6)
> ```
>
> That is a Codex older than `app-server` (confirmed on Homebrew's `codex 0.36.0`, where `codex --help` lists no `app-server`). Check with `codex app-server --help` on the node.
>
> `codexBinary` is the **opt-in** escape hatch for the opposite case — your `codex` is recent enough, and you want the session on that explicitly selected install. Set it and it is used verbatim; leave it unset and nothing is volunteered, because auto-discovery cannot tell a new CLI from one that will kill every session. There is no version probe: naming the key is the assertion.

A host with node (or just `npx`) on the service's `PATH` needs **no configuration** — and note that a node's own `codex` install is not required at all, since the adapter brings its own. The optional keys:

```json
{
  "codexAcpBinary": "/home/pod/.local/share/pnpm/codex-acp",
  "codexBinary": "/home/pod/.local/bin/codex",
  "nodeBinary": "/opt/node-22/bin/node"
}
```

| Key | Effect |
|-----|--------|
| `codexAcpBinary` | `argv[0]`: absolute path to a `codex-acp` executable. Used verbatim, skipping `PATH`, the well-known-path probe and the npx fallback. |
| `codexBinary` | **Opt-in.** Absolute path to a `codex` CLI that exposes `app-server`, exported as `CODEX_PATH`. Never auto-discovered; unset means the adapter's own bundled Codex. |
| `nodeBinary` | Shared with claude-code: the `node` runtime to use instead of the service `PATH`'s. |

Restart the node-agent (`apn restart`) after changing any of these keys.

**Model says it requires a newer Codex:** check the Health note's **Next chat**
engine selection, not your shell's `codex --version`. An installed adapter wins
over the npx fallback, so updating `apn` alone does not replace it. For an npm
installation under `~/.local`, update it explicitly:

```sh
npm install --global --prefix "$HOME/.local" @agentclientprotocol/codex-acp@1.12.0
```

Use the matching package manager/prefix for other installations. Alternatively,
set `codexBinary` to an explicitly tested current CLI. Start a fresh chat after
updating: existing sessions retain their running engine. Health reports the
resolved adapter package and bundled engine versions when package metadata is
available, or the configured override path; standalone binaries are marked
unknown. These are next-session diagnostics, not proof of an existing session's
process version. Source: `internal/descriptor/codex/codex_runtime.go`.


### Cleanup

Disk usage summary for the station's workspace. Actions: prune caches · rotate logs · reclaim space. Each cleanup action shows the bytes to be freed before applying.

---

## 4. Provision a runtime

Provisioning creates a new container with the node-agent baked in, which auto-enrolls and auto-adopts as a station. The management UX is identical to an attached host.

### Docker provisioner (dogfood-proven)

**From the console:**

1. Click **New runtime** (or open the Cmd-K palette → "New runtime").
2. Select **Docker** as the provider.
3. Choose a harness (e.g. **OpenCode** → uses the `agentpod-node-opencode:local` image).
4. Click **Create**.

The hub starts the container. The node-agent inside it auto-enrolls via `PROVISIONING_HUB_URL`. Within seconds, the new node appears online and the station is auto-adopted — ready to drive.

**Destroy a provisioned runtime:**

Open the runtime's detail panel → **Destroy**. This stops and removes the container. The station and node records are cleaned up from the hub registry.

### Cloudflare provisioner

Available in the UI if `ENABLE_CLOUDFLARE_SANDBOXES=true` is set in the hub env. Status: **live-unverified** — use Docker for production provisioning.

### Modal provisioner

Available in the **New runtime** provider list if `ENABLE_MODAL_PROVISIONING=true` is set in the hub env. Configuration: see the `── Provisioning ──` block in `docs/DEPLOYMENT.md`.

#### Cost, before anything else

Modal **Sandboxes** carry roughly a **3× premium over standard Modal compute**, and they bill **wall-clock for as long as the sandbox exists** — not CPU burned. A sandbox sitting at 0% CPU waiting for its operator costs the same as one working flat out. A minimal always-on runtime is about **$21/month**; **Volumes bill separately**, on stored bytes, and keep billing until they are deleted.

A mostly-idle fleet is therefore Modal's worst case, and AgentPod fleets are mostly idle. Modal earns its place for short, bursty, isolated work — a runtime you create, use, and destroy the same day. For a long-lived station that sits waiting for someone to open a terminal, Docker is cheaper by a wide margin and Cloudflare sleeps when idle where Modal does not.

> Pricing figures are Modal's published rates read on **2026-08-13**. Re-check them before turning this on; nothing in the hub reads Modal's price list, and nothing here will tell you if it moves.

#### What a Modal runtime actually is

**A rolling series of disposable sandboxes anchored by one named Volume.** The Volume is named `agentpod-<slugged runtime id>` — `volumeNameFor` lowercases the id, replaces every character outside `[a-z0-9-]` with `-` and truncates to 50 characters, so `rt_3f2a…` becomes `agentpod-rt-3f2a…`, **not** `agentpod-rt_3f2a…`. It holds the workspace at `/workspace` and outlives every sandbox. The sandbox is disposable and always will be.

That shape is not an optimisation. Probed against a real Modal account on **2026-08-13**:

- `terminate` is **irreversible**, and Modal has **no start verb at all**. Every restart is a new sandbox with a new id and a fresh root filesystem.
- Every sandbox is destroyed by the platform at **24 hours**, however healthy it is, with **no warning and no callback**. Nothing in Modal's API rotates for you.
- A Volume mounted **by name** does carry a workspace from one sandbox to the next — a different sandbox id read back a sentinel the previous one wrote. This single fact is what makes Modal usable.
- Modal's **idle** timer is opt-in and off by default, and AgentPod never opts in. A busy-but-quiet station is not reaped the way a Cloudflare sandbox was on 2026-08-12.

Anything written outside `/workspace` — including anything in `$HOME` — is written in sand. That is deliberate for `$HOME`: the node-agent's `config.json` holds the node id and node secret, and keeping it on the disposable root filesystem means no credential is ever left at rest in shared storage. Every new sandbox enrols afresh, the hub resumes the same node with a rotated secret, and the runtime keeps its node id and its history.

#### The 24-hour ceiling, and rotation

Left alone, a Modal station would simply die once a day. The hub does not leave it alone.

`sweepExpiringRuntimes` runs on the existing 15-second sweeper tick and re-creates a runtime's sandbox **30 minutes before the ceiling**, i.e. at about 23h30m of instance age. It re-provisions with the **same runtime id**, so the volume name is the same and the workspace is re-attached; the station re-enrols and **keeps its node id**.

What you see, per runtime, roughly once a day:

1. The status goes to **`provisioning`** for a moment as the sweeper claims the row, then to **`starting`**, both carrying the `statusReason`:
   *"re-created before this substrate's 24h instance lifetime ceiling destroyed it — the workspace is anchored outside the instance and carries over"*.
2. The runtime returns to **`online`** once the new sandbox's node-agent enrols — usually within seconds.
3. Files under `/workspace` carry over. **Processes do not.** Anything running inside the sandbox — a long-lived agent session, a dev server, a `tmux` you left attached — is gone. Treat a Modal station as something that restarts nightly.

Rotation is deliberately narrow, and each narrowing is a refusal to spend money:

- **Only `online` and `starting` rows rotate.** A `stopped`, `asleep`, `stopping`, `error` or `destroyed` runtime is never rotated. Age alone would always say a stopped runtime is due, and resurrecting one starts a sandbox nobody asked for that bills wall-clock until a human notices.
- **Age only.** The substrate is never asked whether the sandbox is alive. A sandbox that crashed in its first minute will crash the same way again, and re-creating it would rebuild and re-bill it every 15 seconds with nobody watching. The node going offline already surfaces that; **Start** is one click for the human who looks.
- **If the re-create fails**, the runtime goes to `error` with a reason naming the ceiling, rather than staying `online` and asserting health up to the moment it vanishes.

#### `MODAL_MAX_LIFETIME_MS` — read this before setting it

Optional, in milliseconds, clamped to 24 hours: it can only ever **shorten** the ceiling. It is read by the driver at hub startup, is **not** validated at boot, and an unset or unparseable value falls back to 24 hours silently. It is also handed to Modal as the sandbox's own timeout, so shortening it genuinely makes Modal kill the sandbox sooner — which is what makes it honest for a rotation drill.

The rotation margin is **`min(30 minutes, ceiling ÷ 2)`**, not a flat 30 minutes. So:

| Ceiling | Rotates at instance age |
|---|---|
| 24h (default) | 23h30m |
| 2h | 1h30m |
| 60m | 30m (the midpoint) |
| 30m | 15m (the midpoint) |
| 10m | 5m (the midpoint) |

Anything **60 minutes or less rotates at the midpoint**. The clamp is deliberate and load-bearing: with a flat 30-minute margin, any ceiling under 30 minutes makes the rotation threshold negative — every instance is born past due, and the hub bills a brand-new sandbox on **every 15-second tick**, forever, with no human in the loop.

To rehearse rotation without waiting a day, set `MODAL_MAX_LIFETIME_MS=1800000` (30 minutes) and restart the hub. Rotation is then due at **15 minutes** of instance age, so a runtime created just now waits 15 minutes; one that has already been up longer than that rotates on the next tick. Unset the variable afterwards — leaving it on makes every station restart every quarter of an hour and re-enrol each time.

#### Stop, Start, Destroy — what each one takes

Modal has no reversible stop, so these verbs do not mean quite what they mean on Docker.

| Action | Sandbox | Volume (`/workspace`) | Notes |
|---|---|---|---|
| **Stop** | terminated, permanently | untouched | The runtime keeps its identity and its files. Reaches `stopped` only once the driver polls Modal and confirms — never merely because the stop call returned. |
| **Start** | a **new** sandbox | re-attached by name | There is no start verb on Modal; the hub re-provisions against the same runtime id. New container, same workspace, same node id, rotated node secret. |
| **Destroy** | terminated | **deleted** | The only action that takes your work, and it is not recoverable. |

**Where the buttons are.** For a Modal runtime, use the **Runtimes** page (`/runtimes`). **Start** appears when the runtime is `stopped` or `error`; **Stop** appears when it is `online`; **Destroy** appears in every state but `provisioning` and `destroyed`. The Stop/Start buttons on a *node's* detail panel are Docker-only — a provisioned Modal node shows just **Destroy** there.

**A leaked Volume bills forever and the console cannot show it.** Destroy terminates the sandbox first and deletes the Volume second, and tolerates "already gone" on both — the 24-hour ceiling means the sandbox really is often gone already. Any *other* failure leaves the runtime un-destroyed with its external id intact, on purpose, so that retrying **Destroy** converges. If a destroy ever reports an error, retry it, and then check the Modal dashboard for a Volume named `agentpod-<slugged runtime id>` — the underscore in `rt_…` is a hyphen in the Volume name, so search for `agentpod-rt-`. Once the runtime row is gone, nothing in AgentPod knows that Volume exists.

#### Credentials and RBAC

`MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET`, from the Modal dashboard, in the hub environment.

**On Modal's Starter plan a token is workspace-wide.** Scoping a token per environment requires Modal's **Team plan (~$250/month)**. There is no way to engineer around this from the hub's side: on Starter, the hub's token can see and destroy everything in that Modal workspace. Use a Modal workspace dedicated to AgentPod and nothing else.

These tokens create infrastructure in a Modal workspace. They cannot reach an enrolled node — enrolment is outbound-dialled and SSH runs from your own machine.

#### The images — one per harness

Modal pulls from a registry, runs **linux/amd64 only**, and requires **python and pip** in the image. There are **three**, because the console offers three harnesses for every provider and each needs its own image:

| Harness | Dockerfile (context `apps/node-agent`) | Published image | Hub variable |
|---|---|---|---|
| Generic | `deploy/Dockerfile.modal` | `agentpod-node-modal` | `NODE_AGENT_MODAL_IMAGE` |
| OpenCode | `deploy/Dockerfile.modal.opencode` | `agentpod-node-modal-opencode` | `NODE_AGENT_MODAL_OPENCODE_IMAGE` |
| Pi | `deploy/Dockerfile.modal.pi` | `agentpod-node-modal-pi` | `NODE_AGENT_MODAL_PI_IMAGE` |

**The hub refuses to boot if any of the three is missing** (issue #283 — before that check, a Modal hub booted clean and answered 502 the first time anyone picked OpenCode or Pi). The harness images are built `FROM` the ordinary harness images, so the opencode/pi version pins live in `Dockerfile.opencode` / `Dockerfile.pi` only.

The OpenCode image sets `AGENTPOD_INNER_ENTRYPOINT=/node-opencode-entrypoint.sh`: Modal starts every image with the same command, so an image whose harness needs a supervision loop has to say so itself. **Known cost:** on Modal, `$HOME` stays on the disposable rootfs (the Volume must never hold node credentials), so an OpenCode station on Modal keeps its *files* across the 24-hour rotation and loses its *conversation history*. Fly, whose `$HOME` is on the volume, keeps both.

Three things are non-negotiable, each fatal on its own and each failing quietly:

1. **python3 and pip must be present.** The driver pulls the image and nothing else; Modal does not inject a python. Without it the sandbox never boots and the only symptom is a runtime stuck in `provisioning` until the sweeper expires it two minutes later.
2. **`ENTRYPOINT` must be empty.** Modal requires any image `ENTRYPOINT` to end in `exec "$@"` so its runtime can take over the command, and the fleet's entrypoint never can — it enrols and then execs its own run loop. `Dockerfile.modal` clears `ENTRYPOINT` and the driver passes `/modal-entrypoint.sh` as the sandbox **command** instead.
3. **linux/amd64 only.** On Apple Silicon the default build is arm64 and Modal rejects it — and the **base** must be amd64 too, or the build fails. `Dockerfile.modal` takes `ARG BASE_IMAGE` so you can build an amd64 base under its own tag instead of clobbering the arm64 `agentpod-node:base` your local Docker provisioner runs.

```bash
# amd64 base (Apple Silicon: this runs under emulation and is slow — wait it out)
docker buildx build --platform linux/amd64 \
  -f apps/node-agent/deploy/Dockerfile.base \
  --build-arg AGENTPOD_VERSION="$(git describe --tags --always)" \
  -t agentpod-node:base-amd64 --load apps/node-agent

# the Modal layer, pushed to a PUBLIC repository
docker buildx build --platform linux/amd64 \
  --build-arg BASE_IMAGE=agentpod-node:base-amd64 \
  -f apps/node-agent/deploy/Dockerfile.modal \
  -t ghcr.io/<owner>/agentpod-node-modal:<release> --push apps/node-agent
```

**The repository must be public.** The driver calls Modal's `images.fromRegistry(tag)` with no Secret, so Modal has no credential to authenticate to a private registry with. A private tag passes the hub's boot check — it looks like a registry reference — and then fails at provision time.

**Prefer the CI pipeline over the hand-build above.** `.github/workflows/publish-images.yml` (Actions → publish-images → Run workflow, choose `all` or one of `fly`, `fly-pi`, `modal`, `modal-opencode`, `modal-pi`, and a tag) builds natively on an amd64 runner, pushes to GHCR, and verifies what it published:

- every image — `agentpod-node version` runs, and an image that compiles the agent reports the `git describe` version it was built from, not `dev`;
- Modal images — `python3` and `pip` exist and `ENTRYPOINT` is empty;
- harness images — the harness binary is resolvable **from a minimal service PATH** with the image's own `ENV` discarded (`env -i PATH=/usr/local/sbin:…:/bin`), which is the shape of the environment the node-agent spawns an ACP adapter in;
- the harness-less image — no harness binary is present, so a "Generic" runtime does not quietly detect stations nobody asked for.

It also stamps the source commit as an image label, which a hand-built tag records nowhere. The commands above remain accurate for building locally when iterating on a Dockerfile.

**Which node-agent a Fly image carries is resolved by the workflow, not pinned in the repo.** The Fly images bake in a *released* binary (verified against `SHA256SUMS`) rather than compiling one the way the Modal images do, so they need a version — and the workflow resolves the latest release at build time, passes it as `--build-arg AGENTPOD_VERSION=…`, and then asserts the pushed image reports that version. A Fly publish therefore always ships the newest agent, with no Dockerfile edit to remember. Leave the optional `node_agent_version` input blank for that; set it only to publish an older release on purpose. The input and the check apply to `fly`/`fly-pi` only — a Modal-only publish never reads them. (Before this, both Fly Dockerfiles hardcoded `v0.1.22` while the fleet ran `v0.1.24`, so a merged node-agent fix could not reach a Fly station at all: issue #290.)

**There is nothing to bump after a release.** The Dockerfile's `ARG AGENTPOD_VERSION` default, which is what a hand-build uses, is empty, so a hand-build downloads the latest release; pass `--build-arg AGENTPOD_VERSION=<tag>` to pin one. The CI guard on that default and the bot-opened `chore/fly-pin-<tag>` PR were removed (#471), and `release-node-agent.yml` is gone (#865): releases are cut by `release.yml`. Why the pin went is in [`fly/node-image/README.md`](../fly/node-image/README.md).

To sanity-check a built image before pushing, run its entrypoint test against a bind mount standing in for the Volume:

```bash
mkdir -p /tmp/fake-volume
docker run --rm --platform linux/amd64 \
  -v "$PWD/apps/node-agent/deploy":/t -v /tmp/fake-volume:/workspace \
  --entrypoint sh agentpod-node-modal:local /t/test-modal-entrypoint.sh
```

#### When a Modal runtime does not come up

- **Hub exits at startup naming a `MODAL_*` variable** — working as designed. Set the variable it names; the check is in `apps/hub/src/validate-config.ts`.
- **Provision fails with "not a registry reference Modal can pull"** — the resolved image had no registry host. This used to be the OpenCode/Pi case, and the hub now refuses to boot rather than letting a user find it; reaching it today means an image variable holds a registry-shaped tag that Modal still cannot pull (a private repository, or a typo in the host).
- **Stuck in `provisioning`, then `error` after two minutes** — the sandbox booted but never enrolled. Read the sandbox's logs in the Modal dashboard. The usual causes are an image without python, an arm64 image, and a `PROVISIONING_HUB_URL` the sandbox cannot reach.
- **`[modal] WARNING: /workspace does not look like a mounted Volume`** in the sandbox log — work written there will be lost at the next rotation. Do not use that station.
- **Every Modal runtime reports trouble at once** — suspect the credentials, not the fleet. An expired `MODAL_TOKEN_SECRET` fails every call. The driver deliberately refuses to translate an unreachable substrate into `stopped`, so this surfaces as `error`, loudly, rather than as a fleet that has quietly gone quiet.

### Fly Machines provisioner

Rents a machine per runtime from [Fly.io](https://fly.io). Available in the UI if
`ENABLE_FLY_PROVISIONING=true` and `FLY_API_TOKEN` are set in the hub env; the
hub refuses to boot with the flag on and no token. Env vars and their traps are
in [docs/DEPLOYMENT.md](./DEPLOYMENT.md#fly-machines-settings).

Unlike Cloudflare, **all three resource tiers work and the harness image is
honoured per machine** — Fly takes `config.guest` and `config.image` on each
machine create, so nothing is frozen at deploy time.

**Which harnesses Fly can actually run**, and it is not all of them:

| Harness | Dockerfile (context = repo root) | Published image | Hub variable |
|---|---|---|---|
| OpenCode | `fly/node-image/Dockerfile` | `agentpod-node-opencode-fly` | `NODE_AGENT_FLY_OPENCODE_IMAGE` |
| Pi | `fly/node-image/Dockerfile.pi` | `agentpod-node-pi-fly` | `NODE_AGENT_FLY_PI_IMAGE` |
| Generic | — none published — | — | `NODE_AGENT_FLY_IMAGE` |

The console offers **Generic** for Fly anyway, and it cannot work: there is no
image to pull. The hub reports that at boot — `⚠️ WARNING` naming
`NODE_AGENT_FLY_IMAGE` — rather than refusing to start, because refusing would
make Fly unbootable for the two harnesses that *do* work. Both Fly images take
the node-agent binary from a **release** (verified against `SHA256SUMS`) rather
than compiling it, and both are pinned to the same version on purpose.

**What the hub creates per runtime**, in this order:

1. A Fly **app**, named `<FLY_APP_PREFIX>-<runtime id>` with underscores
   hyphenated — `rt_3f2a…` becomes `agentpod-rt-3f2a…`. Each gets its own 6PN
   `network`, so one runtime's machine cannot reach another's over Fly's private
   network.
2. A **volume** in it, always named `agentpod_data` (Fly volume names take
   underscores, not hyphens), sized by `FLY_VOLUME_SIZE_GB`, in `FLY_REGION`.
3. A **machine** mounting that volume at `/data`.

The order is not stylistic: a Fly volume is pinned to one physical host, and a
machine created before its volume can be placed on a different host and fail to
attach.

**Destroy deletes the app**, which takes the machine and the volume with it in
one call. That is the reason each runtime gets an app to itself — three ordered
deletes would be three places to fail half-way, and the resource most likely to
be left behind is the one that bills.

#### Cost — read this before enabling

**Fly has no free tier.** (Organisations still on the deprecated Hobby/Launch/
Scale plans keep a legacy allowance — 3 shared-cpu-1x 256 MB VMs and 3 GB of
volume. Those are the same accounts that hit the `FLY_REGION` refusal in
Troubleshooting below.)

Per runtime, for as long as its **app** exists:

| Resource | Bills while |
|---|---|
| Machine compute (CPU + RAM) | the machine is `started` — per second |
| Machine rootfs | the machine is `stopped` (while started it is covered by the compute rate) |
| Volume (`FLY_VOLUME_SIZE_GB`) | the app exists, whether or not any machine runs |

So **`stopped` on Fly does not mean "costing nothing".** Stopping a runtime
stops the compute — the largest line for a running station — and nothing else.
The volume that makes this substrate worth using is the same volume that keeps
billing. **`destroy` is what stops the bill**, because it deletes the app.

Rates from Fly's pricing page, checked 2026-08-13 (against the published page,
not against an invoice — treat them as order-of-magnitude and confirm on your
own bill):

- **Started machine**, region-dependent and charged per second. The tiers are not all
  `shared-cpu-1x` — `FLY_TIERS` in `services/provisioner/fly.ts` is
  `small` = 1 cpu / 1024 MB, `medium` = **2 cpus** / 2048 MB, `large` = **4 cpus** / 4096 MB,
  so the vCPU half of the bill doubles and quadruples with the tier. Roughly ~$5.70/mo for
  `small`; take `medium` and `large` from Fly's calculator with 2 and 4 shared vCPUs rather
  than from a `shared-cpu-1x` row.
  **The `opencode` harness needs `medium` or larger** — measured 2026-08-13, one
  chat turn peaks at 855 MB of harness on top of ~157 MB of OS and node-agent,
  which is the whole of a 1 GB machine (#279). The console no longer offers that
  combination and the hub refuses it with a 400; `small` stays right for a bare
  node (`harness: none`).
- **Volume**: $0.15/GB/month of provisioned capacity — so the default 3 GB is
  about **$0.45/month per runtime, running or stopped**.
- **Stopped rootfs**: $0.15 per GB per 30 days — so it depends on how large the
  harness image is, a dollar-fraction rather than a dollar.

A stopped runtime is therefore **under a dollar a month, indefinitely**, and a
**leaked app** — one whose hub row went away without a successful destroy —
bills that forever with nothing in the console to say it exists. `flyctl apps
list` is the only backstop. The driver already covers the one case it can see: a
`provision` that fails after creating the app deletes the app itself rather than
leaving an orphan the hub never learns the name of.

#### Why a Fly station is not reaped while idle

**The machine is created with no `services` block, and that is load-bearing.**

Fly's autostop is driven by Fly Proxy, and the proxy only reaches machines that
publish inbound `services`. A node-agent dials *out* to the hub and receives
nothing inbound, so any idle timer fed by inbound traffic reads a station in
heavy use as idle. That is not hypothetical: on 2026-08-12 a Cloudflare station
idled out 15 minutes after start, mid-session, and destroyed a file its user had
created four minutes earlier. Measured on Fly the same day: a machine with no
`services`, left idle for 25 minutes with only outbound traffic and sampled every
5 minutes, was `started` at every sample. The hub drives stop and start itself,
as it already does for every other provider.

> **Maintainers: do not add a `services` block to `fly.ts`.** It is the single
> change that would reintroduce the Cloudflare failure on the substrate chosen to
> avoid it, and it would look entirely reasonable in a diff — inbound HTTP to a
> station (a preview URL, a webhook receiver) is a plausible future feature, and
> `services` is how you get it. Adding one re-arms Fly's autostop against a
> workload that by design receives no inbound traffic. `fly.test.ts` pins the
> absence ("NEVER defines a services block"), so the test failure is the warning;
> this paragraph is why deleting the test is not the fix.

#### Why the workspace survives a stop

The Fly **rootfs is wiped on every stop→start** — measured 2026-08-12: a sentinel
written to `/` was gone after a stop→start, while the same sentinel on the
mounted volume was still there, byte-identical, with the machine id and the
volume both preserved.

So nothing that must outlive a stop lives on the rootfs. The image's wrapper
(`fly/node-image/volume-workspace.sh`) symlinks `/workspace` onto the volume and
points `$HOME` there before the harness entrypoint runs, so a restarted station
comes back with its files, its opencode session history **and its node identity**
(`agentpod-node` keeps `nodeId`/`nodeSecret` under `$HOME`). Fly's
`persist_rootfs` is deliberately not used — Fly's own docs disclaim it for
critical data. See `fly/node-image/README.md`.

If the volume fails to mount, the wrapper **exits non-zero rather than running**,
which with Fly's `restart.policy = "always"` is a visible crash loop. That is
deliberate: the alternative is a station that looks healthy while writing the
user's work to a filesystem that is about to be erased.

#### Known wrong number: workspace size on the Health panel

**A Fly station's Health panel reports a workspace of a few bytes.** The number
is wrong; nothing is missing.

The node-agent's disk-usage probe walks the station's workspace with Go's
`filepath.WalkDir`, which does not follow symlinks — and on Fly the workspace
root *is* the symlink `/workspace → /data/workspace`, so the walk measures the
link itself and stops. Every other workspace operation (Files, Terminal, `cd`,
Cleanup) follows the link normally, and the bytes are on the volume where they
belong.

It is not fixed because fixing it means changing node-agent Go — teaching
`refreshDiskUsage` to resolve its root through `filepath.EvalSymlinks` — which is
a fleet-wide binary change and a release, to correct one cosmetic figure on one
substrate. Worth doing eventually; not worth coupling to the Fly driver shipping.

#### Cross-checking against Fly directly

```bash
flyctl apps list                              # one app per runtime, prefixed agentpod-
flyctl machines list -a agentpod-rt-<id>      # state, region, image, machine id
flyctl volumes list -a agentpod-rt-<id>       # the volume holding the workspace
flyctl logs -a agentpod-rt-<id>               # the machine's console
```

A healthy boot logs `[fly] workspace and home anchored on /data`.

The money audit is `flyctl apps list`: **anything prefixed `agentpod-` that the
console does not show as a runtime is leaking.** Destroy it with
`flyctl apps destroy <app> --yes`.

---

## 5. Cmd-K palette

The command palette (`Cmd-K` / `Ctrl-K`) offers exactly four actions plus node navigation
— the full list is the `Command.Item` set in `apps/console/src/lib/components/command-palette.svelte`:

- **New runtime** → `/nodes?action=new-runtime`
- **Create enrollment token** → `/nodes?action=create-token`
- **Fleet** → `/`
- **Settings** → `/settings`
- a **Nodes** group: jump to a node by hostname

There are no station entries and no lifecycle verbs in the palette.

---

## 6. Activity feed

Fleet-wide activity lives on its own **`/activity`** page (`GET /api/activity`): file writes,
terminal sessions opened, lifecycle events, config edits. A single station's own audit trail
is on that station's Activity tab (`GET /api/stations/:id/activity`). There is no
always-visible ticker; the strip at the bottom of the console on narrow viewports is the
mobile navigation bar.

---

## 7. Matrix identity

Hermes stations that have a Matrix identity configured display the **Matrix ID** and a `matrix.to` deep-link in the station detail panel, so you can open a conversation with that agent identity directly from the console.

### 7a. The homeserver

`id.agentpod.dev` runs **tuwunel** (Apache-2.0), on the same host as the hub. It
replaced Synapse (AGPLv3) on 2026-08-16; see
`docs/superpowers/specs/2026-08-16-tuwunel-appservice-spike-findings.md` for why,
and what was verified before the switch.

| | |
|---|---|
| service | `tuwunel` (systemd → Docker, unit in `deploy/tuwunel/`) |
| listens | `127.0.0.1:6167`, never exposed directly; nginx proxies `/_matrix` |
| data | `/var/lib/tuwunel` (RocksDB, embedded — there is no separate database) |
| config | `/etc/tuwunel/tuwunel.toml` |
| appservice | `/etc/tuwunel/appservices/agentpod.yaml` — namespaces `@agent_.*`, `#agentpod_.*` |
| backups | `/var/backups/tuwunel`, nightly at 04:17 via `/etc/cron.d/tuwunel-backup` |

```sh
systemctl status tuwunel
journalctl -u tuwunel -f
curl -s localhost:6167/_matrix/client/versions      # is it serving?
```

**Two log lines that look like faults and are not.** `ERROR … loopback/localhost
listening address … will NOT work` is a false positive under `--network host`,
where 127.0.0.1 *is* the host. `Error response from daemon: No such container:
tuwunel` is the unit's `ExecStartPre=-docker rm -f`, which is why it carries a
`-`.

**Registration is closed** (`allow_registration = false`). Accounts are made
deliberately: the appservice registers agents inside its own namespace, and a
human needs the admin console.

### 7b. Admin commands

tuwunel has **no Synapse-style admin HTTP API**. Its admin surface is a room —
`!<admin room>:id.agentpod.dev` (its id is in the operator's own records), which the operator's own account is a member of. Send
`!admin <command>` as an ordinary message:

```
!admin server help
!admin users list-users
!admin users create-user <name> [password]      # prints the password — see below
!admin server backup-database
```

**`create-user` echoes the generated password** into whatever ran it. If that is
a terminal or a transcript, follow with `!admin users reset-password <name>` and
keep only the second one.

When the server is stopped, the same commands run offline against the database
with `--execute`, which is how the first admin was made:

```sh
systemctl stop tuwunel
docker run --rm --network host -v /var/lib/tuwunel:/var/lib/tuwunel \
  -v /etc/tuwunel/tuwunel.toml:/etc/tuwunel/tuwunel.toml:ro \
  -e TUWUNEL_CONFIG=/etc/tuwunel/tuwunel.toml \
  ghcr.io/matrix-construct/tuwunel:latest --execute 'users make-user-admin <name>'
systemctl start tuwunel
```

Only one process may hold the RocksDB lock, which is why this needs the stop.

### 7b-bis. The agents' crypto stores

When the bridge runs with `MATRIX_CRYPTO_STORE_DIR` set, each agent keeps an
olm/megolm store under `/var/lib/agentpod/crypto/<localpart>/`. These hold the
**only** copy of that agent's device keys and of every megolm session it has
been given. Lose one and every encrypted room that agent is in becomes
permanently unreadable to it — there is no server-side copy to fall back on,
because that is the point of end-to-end encryption.

`backup-infra.sh` covers them, and **not by copying the files**. Each store is
SQLite with a write-ahead log, so the directory holds a `.sqlite3` beside a
`-wal` and a `-shm`; handing those three live files to restic can catch them
at different instants and produce a set that does not reconstitute. A crypto
store that half-restores is worse than one that is missing, because an agent
holds keys for some rooms and not others with no way to tell which.

So the backup takes SQLite's own online snapshot first:

```sh
sqlite3 "$db" ".backup '$CRYPTO_DUMP/$agent.sqlite3'"
```

which is consistent against a database being written to — the same reason
tuwunel gets a checkpoint rather than a file copy.

The staging copies are plaintext key material outside the encrypted
repository, so the script's `trap` removes them on exit, success or failure.

Verified end to end rather than by reading: a store was created, backed up,
restored from the repository, and its contents and `PRAGMA integrity_check`
confirmed on the restored copy.

**If a store is lost and there is no backup, the agent gets a new device.** A
Matrix device's identity keys are write-once: a store that comes back without
its `device` file logs in again, is issued a *different* device, and holds keys
that device never uploaded. Senders then fail to start olm sessions and
withhold the room key with `m.no_olm` — nothing errors, the agent simply stops
being able to read anything new.

That is why the backup copies `device` beside the database, and why the two
must be restored together. With both gone, delete the agent's crypto store
directory and let it log in afresh; its old encrypted history stays unreadable
and only new messages recover.

**A message that arrives before its key waits in `matrix_pending_decrypts`.** A room key and the
event it opens can land in either order. The hub logs `a message cannot be decrypted yet; it
waits for its key`, keeps the still-encrypted event in that table, and tries it again whenever new
keys arrive and once at boot, logging `decrypted a message once its key arrived` when it can.
After five minutes it gives up with `gave up decrypting a message for an agent`. At most 200 wait.
Until 2026-11-11 the wait was in memory, so a hub restart lost a gate decision whose key was late,
silently. A restart is now only a pause.

### 7b-ter. Why MSC4190 is off

`io.element.msc4190` lets an appservice create a device for a virtual user
(`PUT /_matrix/client/v3/devices/{id}`), which is how the bridge first gave
each agent a crypto device. **Enabling it also switches appservice login off
for the entire appservice**, and tuwunel says so once asked:

```
M_APPSERVICE_LOGIN_UNSUPPORTED: Appservice has MSC4190 device management
enabled; appservice login is unsupported.
```

That broke two things at once: station provisioning (`ensureUser`, which never
wanted a token and now sends `inhibit_login: true`), and minting or rotating an
agent's own credential — which has no replacement under MSC4190 and is how the
14 harness-mode stations are given a Matrix account at all.

**So the flag is off, and the bridge takes its device from an appservice login
instead** — the same mechanism harness credentials already use. The device id
is written to `device` inside the agent's crypto store; the access token the
login returns is discarded, because crypto requests still go out as the
appservice with `?user_id=&device_id=`. Verified against tuwunel 1.8.3 with the
flag off: MSC3202 bookkeeping and MSC4203 to-device delivery both keep working,
and the end-to-end test passes.

> **`org.matrix.msc3202` must stay on.** It is a separate switch, and it is
> what carries device-list changes and one-time-key counts to the bridge.
> To-device delivery (MSC4203) rides along with it.

Closed by [#435](https://github.com/SuperJackfruitLabs/agentpod/issues/435).

### 7c. Backups, and restoring one

`backup-database` writes a **RocksDB checkpoint while the server keeps running** —
consistent by construction, unlike copying live files. `database_backups_to_keep`
holds the last 3.

```sh
/usr/local/bin/tuwunel-backup.sh          # take one now
ls /var/backups/tuwunel/
```

Restoring is a startup flag: `--restore-backup [<id>]` restores before opening
the database, most recent when no id is given. `!admin server list-backups` lists
them.

> **Every path in `tuwunel.toml` must also be mounted in the unit.** The backup
> path was configured before it was mounted, and `backup-database` failed with
> "No such file or directory" for a directory that plainly existed on the host.

**Off-site is still an open gap.** The nightly backup is on the same disk as the
thing it protects. The Synapse-era archive was copied off manually
(`~/agentpod-backups/matrix-backup-2026-08-16.tar.gz`); nothing does that on a
schedule yet.

### 7d. The Matrix bridge

Every station gets a Matrix identity and a room, so an agent whose harness has
never spoken Matrix can be talked to from a phone. Design:
`docs/superpowers/specs/2026-08-16-matrix-application-service-design.md`.

| | |
|---|---|
| switch | `ENABLE_MATRIX_BRIDGE` — the **literal lowercase `true`**; `1`, `TRUE` and `yes` are off |
| config | `MATRIX_HOMESERVER_URL` (default `http://127.0.0.1:6167`), `MATRIX_SERVER_NAME`, `MATRIX_AS_TOKEN`, `MATRIX_HS_TOKEN` |
| voice notes | Set in the console: **Admin → Transcription** (the hub default: provider, URL, model, API key, longest note, 10–600 s; *Test connection* sends one second of silence) and per station in the station page's **Voice notes** section (inherit / off / custom). API keys are stored encrypted with `ENCRYPTION_KEY` and never shown again. Until an admin saves the hub default, the hub falls back to `TRANSCRIBE_URL`, `TRANSCRIBE_API_KEY`, `TRANSCRIBE_MODEL` (default `large-v3-turbo`); once saved, the env is ignored. Any OpenAI-compatible `/v1/audio/transcriptions`: the self-hosted transcriber on delta (`deploy/transcriber`), or a hosted provider. None configured, a voice note reaches the agent as a note that it could not be heard. Settings are cached for 30 s per hub process; a save clears the cache |
| voice replies | Set in the console: **Admin → Speech** (the hub default: URL, API key, default voice, when agents speak, longest reply spoken 100–4096 characters; *Test and play* speaks a sentence and plays it) and per station in the station page's **Voice replies** section. Until an admin saves the hub default, the hub falls back to `SPEECH_URL`, `SPEECH_API_KEY`, `SPEECH_VOICE` (empty: each agent its own), `SPEECH_MODE` (`off` \| `voice_in` \| `always`, default `voice_in`) and `SPEECH_MAX_CHARS` (default 1500). See **Voice replies** below |
| a station's user | `@agent_<node>__<station>:id.agentpod.dev` — **two** underscores between the halves |
| its room | `#agentpod_<node>__<station>:id.agentpod.dev` |

**Finding an agent's room.** The names are derived from the node and the station
key, so `openclaw:fern` on `hotel` is
`#agentpod_hotel__openclaw_fern`. The member list shows the readable
form — `fern (openclaw @ hotel)`.

**Voice notes** are transcribed before the agent sees them: the transcript is
posted in the room as a reply to the note, and the agent gets it marked
`[Voice note, 0:42, transcribed]`. Five minutes at most by default (the
longest note is a setting). The self-hosted transcriber takes ~13 s for a
short note and ~80 s for five minutes on delta's CPU; a hosted provider is
seconds. See `deploy/transcriber/README.md`.

**Voice replies.** A bridge-mode agent (Claude Code, Codex, opencode, Pi, any
ACP-bridged agent — the hub posts its messages) can answer with a voice note
after its text. The speech service is anything with OpenAI's
`POST /v1/audio/speech`; AgentPod's own (`deploy/speech`, Kokoro on delta,
`http://192.0.2.87:8841`) also returns the waveform the voice note draws.

- **Which service**, most specific first: the station's own (*custom*), the
  station saying *off*, the hub default saved in **Admin → Speech**, the
  `SPEECH_*` env (only while nothing is saved), none. A saved but disabled hub
  default is off, not a fall-through to the env. Cached 30 s per hub process;
  a save clears it. Keys are encrypted with `ENCRYPTION_KEY`, never shown
  again, and kept out of the generic settings dump.
- **Which voice**: the station's, else the hub's default voice, else one
  **assigned from the station's id** — FNV-1a of the id over fifteen curated
  voices (`CURATED_VOICES` in `services/speech/speech-settings.ts`; append only, since
  reordering re-voices every unassigned agent). Stable across restarts, and
  different agents mostly sound different. The station page shows it as
  *Assigned: …* and the owner may pick another, or type a blend
  (`af_heart:60+af_bella:40`).
- **When it speaks** — *speak replies*, the station's else the hub's:
  `voice_in` answers a voice note with a voice note (any turn a user voice
  note started, heard or not, including a queued batch holding one);
  `always` speaks every turn that ended with text; `off` never.
- **What is spoken**: the whole turn's text as posted (a turn that flushed in
  parts, e.g. around a permission question, is joined). Longer than the
  limit, it is spoken up to the last sentence (or paragraph) end within it,
  and nothing is added — the text above has the rest. The service normalises
  markdown, code and numbers itself. An error turn, a silent turn and an
  empty turn are never spoken.
- **Order and failure**: the text is posted first and is never delayed by
  speech; synthesis starts after the turn ends and is not awaited. If the
  service is down, busy (503), slow (150 s) or the upload is refused, the hub
  logs **one** warning (`could not speak an agent's reply`, with station, room
  and reason) and posts nothing — no error card; the answer already arrived.
  One voice reply per turn. Logs carry duration, characters, voice and
  latency; never the text.
- **What is posted**, as the agent: `m.room.message` / `msgtype: m.audio`,
  `body` and `filename` `Voice message.ogg`, `info {mimetype: audio/ogg, size,
  duration}`, `org.matrix.msc1767.audio {duration, waveform}`,
  `org.matrix.msc3245.voice: {}` and `dev.agentpod.voice_reply {schema_version:
  1, text_event_id, voice, seconds}`. **Not** an `m.in_reply_to` to the text:
  every client that does not know the key would quote the whole answer again
  above the voice note; `text_event_id` says which message it speaks. Noted as
  a quiet hub event, so the push gateway does not buzz a second time.
- **Encrypted rooms**: the Ogg is encrypted per the spec's attachment scheme
  (AES-256-CTR, SHA-256 of the ciphertext, JWK key, `v2` —
  `attachments.encryptAttachment`), the ciphertext is uploaded as
  `application/octet-stream`, and the event carries `file` instead of `url`;
  the event itself is then Megolm-encrypted like every other agent message. A
  plaintext bridge (no crypto store) sends `url`, as it sends everything in
  the clear.
- **Harness-mode stations** (Hermes, OpenClaw with their own Matrix client)
  speak for themselves: the hub never speaks for them. A Hermes station's
  voice is pushed into its profile with **Apply to harness** — see *Voice
  replies from a harness-mode station* below.
- **Fallback**: none. A Cloudflare Workers AI (Aura) fallback for when
  delta is down is not implemented — the hub has no Workers AI credentials
  (its `CLOUDFLARE_*` settings are for Sandboxes). TODO once it does.

The console lists voices and plays samples through the hub
(`GET /api/speech/voices`, cached 5 min; `GET /api/speech/voices/:id/preview`),
so browsers never need the service's token or its Tailscale address.

**Harness-mode stations** hear voice notes through their own Matrix client and
transcribe them with their harness's own STT config, so saving the setting does
not reach them by itself. For a harness-mode **Hermes** station the station
page's **Voice notes** section has **Apply to harness** (save first): the hub
sends `transcription.apply` to the station's node, carrying only the station
key and id. The node fetches the resolved setting — key included — from
`POST /api/nodes/:nodeId/stations/:stationId/transcription` with its own node
credential (the same split as `matrix.adopt`: no secret in a broker frame), and
writes it into the profile (`~/.hermes/config.yaml` + `.env` for the root
station, `~/.hermes/profiles/<name>/` for a profile):

- `config.yaml`: `stt.enabled`, `stt.provider: openai`, `stt.openai.model` —
  edited in place, everything else in the file kept. Off writes
  `stt.enabled: false` and nothing else.
- `.env`: `STT_OPENAI_BASE_URL=<url>/v1` and `VOICE_TOOLS_OPENAI_KEY=<key>`,
  replaced or appended, every other line untouched (0600). Off leaves `.env`
  alone.

It then restarts the harness and the console says **Applied — restarted**. A
profile that shares the root gateway's Matrix identity has no `lifecycle`
capability (#273): the config is written but nothing restarts, and the console
says **Applied — restart the gateway to pick it up** — restart the root
`hermes` station. A profile without both `config.yaml` and `.env` is refused
untouched. Other harnesses are refused (400). Needs a node-agent release that
contains `transcription.apply`; an older node answers the verb as unknown and
the console shows that error — roll the node first (`apn update`, or
**Update** in the console). Changing the hub default later does not re-push:
apply again on each harness station.

**Voice replies from a harness-mode station.** A harness-mode Hermes station
posts its own replies, so it speaks them with Hermes's own text-to-speech; the
hub's setting reaches it the same way the transcription setting does. The
station page's **Voice replies** section has **Apply to harness** (save
first): the hub sends `speech.apply` (station key and id only) to the node,
the node fetches `{url, apiKey, voice, speakMode}` from
`POST /api/nodes/:nodeId/stations/:stationId/speech` with its node credential
(same 401/403 rules as the transcription endpoint; the key is never logged),
writes the profile and restarts the station's own unit through `lifecycle`
(#589 — never a second gateway). What it writes:

- `config.yaml`: `tts.provider: openai` and, under `tts.openai`, `base_url:
  <url>/v1`, `model: kokoro` (the service ignores the model), `voice: <voice>`
  (an id, a blend like `af_heart:60+af_bella:40`, or an OpenAI alias — the
  service resolves it) and `api_key: ${AGENTPOD_TTS_API_KEY}`. Hermes expands
  `${VAR}` from the profile's own `.env`, so the key never lands in
  `config.yaml`. Every other key under `tts` is left alone — the operator's
  `providers.cloudflare-aura` command provider above all — and the node
  refuses the write if anything else in the file would change.
- `.env`: `AGENTPOD_TTS_API_KEY=<key>` (0600, every other line untouched). Not
  `VOICE_TOOLS_OPENAI_KEY`: Hermes's OpenAI STT reads that one too, and
  `transcription.apply` puts the transcription service's key there.
- `voice.auto_tts` for the speak mode: `always` → `true`, `off` → `false`,
  `voice_in` → left as it is (see below).

What Hermes then does (read from the installed Hermes on foxtrot, 2026-09-30):
with `voice.auto_tts: true` it speaks every reply — a reply to a voice note
through the Matrix adapter's auto-TTS, a reply to text through the gateway's
voice reply — synthesised as `.ogg`, i.e. `response_format: opus`, which the
speech service answers with Ogg/Opus. The Matrix adapter posts it as `m.audio`
with `org.matrix.msc3245.voice` and `org.matrix.msc1767.audio {duration,
waveform}` (computed by Hermes itself), before the text. It carries no
`dev.agentpod.voice_reply` — that key is the hub's. With `voice.auto_tts: false`
it speaks only when the agent calls its `text_to_speech` tool, or in a room
where someone sent `/voice on` (voice notes answered with voice) or `/voice tts`
(every reply).

The console's result line says both: **Applied — restarted** (or **restart the
gateway**, for a #273 profile without `lifecycle`) and what the agent will now
do on its own. **Known gaps**:

- **`voice_in` has no Hermes profile setting.** Hermes's "answer a voice note
  with a voice note" exists only per room (`/voice on`, stored in the gateway's
  voice-mode file, keyed by room); `voice.auto_tts: true` speaks every reply.
  So `voice_in` sets the provider and voice and leaves `voice.auto_tts` as it
  was (off unless someone turned it on) — the agent answers in voice where a
  room has sent `/voice on`, and the console says so.
- **The longest reply spoken** (`maxChars`) is not pushed: Hermes has no cut —
  it splits a long reply into several clips (its `openai` cap is 4096
  characters, the speech service's own limit).
- **Fallback**: Hermes has no TTS fallback-provider list, so a harness station
  whose speech service is down sends no voice note (the text still arrives).
  The `cloudflare-aura` provider stays defined; `tts.provider:
  cloudflare-aura` in the profile switches back by hand.
- **Off** (no speech service for the station) sets `voice.auto_tts: false` and
  leaves `tts` and `.env` as they were, so the agent's own `text_to_speech` tool
  still reaches the last applied service. Only Hermes is supported: a
  harness-mode OpenClaw station is refused (400, *not supported yet*); OpenClaw
  stations are normally bridge-mode, where the hub speaks for them.
- Needs a node-agent release containing `speech.apply` (nodes that know only
  `transcription.apply` keep working for that verb; this one answers 502 with
  "update its node"). Changing the hub default later does not re-push: apply
  again on each harness station.

**Who may talk to an agent** is the control pair, unchanged. A refusal arrives
**in the room**, saying which of the three things happened: the hub does not
recognise the sender, the sender's grant does not cover that agent, or the
station could not be reached.

**Turning it off** is one field in the homeserver's registration file:

```yaml
url: null          # was http://127.0.0.1:3001
```

then `systemctl restart tuwunel`. The hub keeps running; the homeserver simply
stops pushing. This is also the state the bridge shipped in, which is why the
health check treats "no transaction has ever arrived" as **silent**, not healthy:
a registration with no `url` is a perfectly healthy Application Service
connected to nothing, and that went unnoticed for months.

**Two modes, and only ever one answerer.** A station is `bridge` (the
Application Service speaks for it — the default, and no credential exists
anywhere) or `harness` (it runs its own Matrix client). `POST
/api/stations/:id/matrix/credentials` issues a token and flips the mode in the
same write; it needs `mayGrantReach`, because handing an agent a credential is
granting it reach.

### 7e. Creating a new agent

`hermes-agents onboard` created a Matrix account through the **Synapse admin
API** with a token stored on golf — a credential that could create,
deactivate or take over any account on the homeserver, including a human's. That
API does not exist on tuwunel, so the Matrix half of that command cannot work
and must not be used.

Use `scripts/onboard-agent.sh` on the host instead:

```sh
# 1. create the harness profile as usual (hermes-agents create-service, etc.)
# 2. then, on that host:
AGENTPOD_HUB_URL=https://hub.agentpod.dev \
AGENTPOD_API_TOKEN=<hub token> \
  ./onboard-agent.sh hermes:analyst-hazel
```

It never talks to the homeserver. It waits for the node agent to detect the
station, adopts it through the hub, and **adoption is what makes the bridge
provision** an identity and a DM room. The credential it holds is a hub token,
so everything it can do is something the control pair already governs.

**The ordering inverted**, and it is the thing to remember: the old flow made the
Matrix account first and the agent second; now the station must exist before it
can have an identity.

### 7f. Approving an agent's action from the room

An agent in `ask` mode parks when it wants to run a tool, and the bridge posts
the question where you are:

```
Permission needed: Write src/main.ts

1. Allow once
2. Allow always
3. Reject

Reply with the number, or the option's name.
```

Reply with `1`, or `Allow once`. Nothing else counts: a reply that is not
plainly one of the options approves nothing and shows the list again. That is
deliberate — against options named *Allow once* and *Allow always*, a bare
"yes" does not say which, and approving a tool call you did not mean to
approve is the one failure worth being pedantic about.

Approving is dispatching by another name, so it needs the same `mayDispatch`
grant as sending the agent a message. A question stops standing the moment the
turn moves on — answered in the console, cancelled, or failed — so a room can
never approve something already decided.

### 7g. Spaces: one per node

A flat roster is fine at 32 agents and unusable at 200, so every agent's room
hangs under a Matrix space named for the machine it runs on — `golf`,
`hotel`, and so on. Clients that read the hierarchy group the roster by it
for free: supermessage's space rail scopes its list this way, and Element reads
the same edges. **You are invited to each space as it is created; accept the
invite or you will not see it.**

Nothing to configure. Every station has a node, so every station has a space —
there is no labelling step between adopting an agent and it landing somewhere
sensible.

- An agent that **moves machines** moves space: the old `m.space.child` edge is
  removed and the new one added, so a room never hangs under two nodes at once.
- A **mission** hangs in the one shared `Missions` space, whatever its members'
  nodes. A mission that spans machines — which is the point of a mission —
  belongs to all of them and to none, and filing it under one member's node
  would be picking a member.

Filing happens during provisioning, so it is idempotent and self-healing: a
node that reconnects re-files its stations, and restarting the hub moves
nothing twice.

**`purpose` is still recorded** on stations and nodes (`PUT
/api/stations/:id/purpose`, `PUT /api/nodes/:id/purpose`, and the fields in the
console). It says what an agent is FOR, which a machine name cannot — but
nothing groups by it. It is the raw material for tags, which can overlap and do
not fight a hierarchy the way a second axis of spaces would.

### 7h. What happened to the Synapse history

The old homeserver's 19,603 events are **not in tuwunel** — there is no supported
import path from Synapse into the Conduit lineage, and Matrix here carries a
projection rather than the truth (`acp_events` is the transcript of record). The
SQLite database, its signing key and the appservice registration are preserved in
`/root/matrix-backup-2026-08-16/` on the host and in
`~/agentpod-backups/` off it. To read that history, run a throwaway Synapse
against a *copy* — never against the original.

### 7i. Push notifications: the hub is the push gateway

supermessage on iOS registers an HTTP pusher with tuwunel (`format:
event_id_only`, `data.url` = `https://hub.agentpod.dev/_matrix/push/v1/notify`),
and tuwunel calls the hub for every event that should reach a phone. The hub
turns each call into one APNs push per device. There is no Sygnal (operator
decision, 2026-09-28).

**Configure** — in `/etc/agentpod/hub.env`, then `systemctl restart agentpod-hub`:

```bash
APNS_KEY_PATH=/etc/agentpod/apns/AuthKey_8R6R2N4MM8.p8   # 0600 root; read once at boot
APNS_KEY_ID=8R6R2N4MM8
APNS_TEAM_ID=N2QQPW2BRJ
APNS_TOPIC=dev.supermessage.ios
PUSH_APP_IDS=dev.supermessage.ios:production,dev.supermessage.ios.dev:sandbox
```

All five or none. With none set the route answers **404**; with some set, or a
key file the hub cannot read, the boot log says `push gateway is misconfigured`
/ `cannot read its APNs key` and the route stays 404. The hub still boots:
pushes are not worth taking the control plane down for. A working gateway logs
`push gateway on` with its topic and app ids.

**What a push carries** — `{"aps":{"alert":{"title":"supermessage","body":"New
message"},"mutable-content":1,"sound":"default","badge":<unread>,"thread-id":<room>},
"room_id","event_id","unread_count"}`. Never message content, and never anything
a `full`-format pusher would add: the app's Notification Service Extension
fetches and decrypts the event itself. The one addition: the push for an agent's answer
that ended a turn with tools also carries `"turn":{"total":7,"failed":1}` —
counts only — which the app's widget recap reads ("Finished · 7 steps",
"Failed at step 4 of 7"). The answer's send is announced like a quiet send, so
a push that beats its response waits (≤ 500 ms) for the counts.

**The exception: the fleet Live Activity sends text to Apple.** By operator
decision (2026-09-29) the Lock Screen fleet card is pushed by the hub, and its
pushes carry **agent names, the current step's title, and a pending decision's
question and option labels in plaintext** — readable by Apple in transit. The
message push above still carries ids only; nothing else widened. `apns-collapse-id` is the event id, the
same id the app's local notifier uses, so the two dedupe. Priority 10, or 5 when
tuwunel says `prio: low`; expiry 24 h.

When the event is one the hub itself posted as a **permission request** or a
**superpipeline gate**, `aps` also carries `"category":"PERMISSION"` / `"GATE"`
and `"interruption-level":"time-sensitive"`. The hub remembers those ids in
memory for six hours, so a push that loses the race with the send, or arrives
after a restart, just goes out untagged.

**The one-question-one-push rule.** A permission request or a gate is ONE prose
`m.room.message` carrying the structured request under
`dev.agentpod.permission` / `dev.superpipeline.gate`
(`packages/contract/src/matrix-events.ts`). While
`AGENTPOD_LEGACY_PERMISSION_EVENTS` is on — the default — the old separate
custom events (`dev.agentpod.permission.v1`, `dev.superpipeline.gate.v1`) are
still sent beside it for the supermessage builds already in the field. In an
encrypted room those would push too, so the gateway drops the push for a legacy
event whose prose landed. Turn the flag off (`AGENTPOD_LEGACY_PERMISSION_EVENTS=false`)
once every client reads the embedded key. Answers work either way: a permission
answer is matched against the request the hub holds for the room, and a gate
decision may reference either the prose or the legacy event.

**Permissions are recorded and expire** (charter: strict decisions and harness
permissions bind their subject). The permission prose message also carries
`dev.agentpod.permission.v2` (meanings, scopes and a `harness-permission/v1`
subject; the envelope is treaty's `@superjackfruitlabs/treaty-matrix-events`, the hub's half
`apps/hub/src/services/matrix-as/harness-permission.ts`), and each request
is recorded in `matrix_permission_requests` (migration 0122): its digest, options,
expiry, and how it closed — `answered` (with `answered_by_principal` and
`answered_via`: room, console, board or editor), `expired` or `cancelled`; `claimed`
is the brief state while one closer (a room answer, the sweep) holds it. An answer
from any surface closes the record and the room's card (the hub reads the session's
`permission-answer`), and a session ending closes it as withdrawn. The session's `permission-answer` event now names who answered
(`answeredBy: {via: room|console|board|editor, …}`), and `answerPermission` refuses
an option the request did not offer, from every surface. A request unanswered for
30 minutes is expired by a once-a-minute sweep: the agent gets ACP `cancelled`, the
room gets a line and `dev.agentpod.permission.outcome.v1`; if nothing was still
parked, it is closed as withdrawn, never posted as expired. A typed number cannot
allow a request whose card could not show everything, any more than a button can. A typed reply to a
closed request is refused in the room and never prompted to the agent. Logs:
`matrix-permissions` (`a permission.answer.v2 was refused` with the reason;
`a late reply to a closed permission request was not passed to the agent`).
Pending permissions still do not survive a restart (the ACP session does not);
the sweep closes their rows when their time is up. A board that refuses a
board-dispatched permission's envelope gets it again with only the options that
reject, so it can never record an approval bound to nothing.

**What never pushes.** The hub's own reactions on a message (👀 working, ✅
done, ❌ failed) and a turn's activity record (`dev.agentpod.turn.v1`, which is
`m.room.encrypted` in an encrypted room and so matches `.m.rule.encrypted`) are
noted as *quiet* by the client every agent speaks through
(`services/matrix-as/push-quiet.ts`); the gateway answers their pushes as
delivered and sends nothing to Apple. Without that the app's extension blanks
them, and iOS — without Apple's filtering entitlement — shows the empty push.
tuwunel can push before the hub's send has returned the event id (about a third
of turn records, measured), so a quiet send is announced for its room before it
is made, and a push for an unknown event in a room with one in flight waits for
it — at most 500 ms (`QUIET_WAIT_MS`). A room with nothing in flight waits for
nothing. A counts-only notice (tuwunel's badge refresh, no `event_id`) is also
answered and dropped. `LOG_LEVEL=debug` logs each `push decision` with its
`timing`: `known-before`, `known-after-wait` or `unknown`, and `waitedMs`.

Events a **harness-mode** agent posts itself (its own reactions and edits —
Hermes does both) never pass through the hub, so the gateway cannot tell them
apart; those need the app-side fix or the entitlement.

**The fleet Live Activity** (supermessage spec
`docs/superpowers/specs/2026-09-29-fleet-live-activity-and-recap-widgets-design.md`,
Part A). No new variables: it uses the APNS_* above, with
`apns-push-type: liveactivity` on the topic `<APNS_TOPIC>.push-type.liveactivity`,
and is on exactly when the gateway is.

- **Tokens** — the app registers them at
  `POST /_supermessage/v1/live-activity/tokens`
  (`{kind: "start"|"update", token, environment, device_id, activity_id?}`) and
  removes them with `DELETE` on the same path. Auth is the user's Matrix access
  token, checked against tuwunel's `whoami` at `MATRIX_HOMESERVER_URL` (a success
  is cached 60 s); the owner is whoever whoami names. 401 for a token tuwunel
  refuses, 502 when tuwunel cannot be reached, **503 when the gateway is off**.
  Stored in `live_activity_tokens` (migration 0081, applied on boot). A token
  APNs refuses is deleted; an update token is deleted once its activity is ended.
- **What it shows** — per reader (the station owner, as for the live stream):
  each agent that is working, waiting on a decision, or did something in the
  last 15 minutes (at most 3 rows, the rest counted), and the oldest pending
  permission or gate with up to two inline options (allow-once/reject,
  approve/reject — never "always").
  Each row also carries the agent's Matrix id (the app keys its cached avatar
  by it); a working row its phase (`thinking` from the turn's start and after
  a thought, `tools` after a tool update, `writing` once answer text streams —
  the phase only, never the thought or the answer); and a done or failed row
  its turn's start as `since` and its finish as `endedAt` (supermessage spec
  `2026-09-30-fleet-card-a-plus-c-design.md`, A1).
- **When it pushes** — `start` (push-to-start) only when the reader has no
  update token; routine changes at most once per 3 s at priority 5; a decision
  arriving or a turn finishing at once at priority 10 (a decision arriving never
  alerts through the card — its ordinary message notification buzzes; only a
  push-to-start carries an alert, as APNs requires); a decision clearing at once at priority 5; `end` once every agent has
  been quiet 15 minutes with nothing pending, dismissed two minutes later after
  a finished turn, at once otherwise. Updates carry a 15-minute `stale-date`.
- **Restarts** — fleet state is in memory. After a restart, a reader with an
  update token on file keeps their card; it is updated when work arrives and
  ended if none does within 15 minutes. Pending permissions are lost with the
  process as before; pending gates come back with the next gate sweep (≤ 5 min).
- `LOG_LEVEL=info` logs each token registered/removed (`live-activity-tokens`)
  and each refused or failed Live Activity push (`fleet-live`).
- **Agents that are their own Matrix client** (harness-mode Hermes with
  `agentpod-live` ≥ 0.2.0 — every Foxtrot agent) never pass the hub's bridge, so
  their plugin reports each turn: one JSON line to the node's
  `~/.agentpod/fleet.sock`, forwarded as a `fleet.report` frame over the
  node's gateway connection (`packages/contract/src/fleet-report.ts`). The hub
  believes a report only for the station **on that node** whose `matrix_id` is
  the reporting agent, and only when the report's reader is that station's
  owner's Matrix id; a room the hub knows to be another station's is refused,
  and a report more than 2 minutes old is dropped. Reports become the same
  fleet events the bridge notes, so plugin and bridge agents share one card.
  An approval shows as the agent's pending decision with no inline buttons (it
  is answered in the room). The plugin's `writing` report (the answer began, no text)
  gives its row the Writing phase; with a plugin older than that, or a hub
  older than that report kind (which drops it), the row goes thinking → tools
  and never shows writing. A turn that ran tools also reports its answer's
  event id, and its room's pushes wait (≤ 500 ms, for at most 15 s after the
  turn) for it, so the answer push carries `turn` counts too; a push that beats
  the turn's finish report goes without them. Needs a node with the
  `fleet.reports` capability. `LOG_LEVEL=info` logs `fleet report applied`
  (component `fleet-agent-reports`) per turn start/finish/answer/decision, and
  `a fleet report from an agent this node does not host; dropped` at most once
  a minute per agent.

**Defences** — the Push Gateway API has no authentication, so the route has
its own: a 64 KiB body cap (413), a strict schema (400), an allowlist of app ids
(`PUSH_APP_IDS`; any other app id is dropped and logged, not rejected), and 60
pushes a minute per pushkey (over that, dropped). Logs name a pushkey by its
first eight characters only, and never print the JWT.

**`rejected`** — the hub answers `{"rejected":[…]}` with the pushkeys APNs says
are dead (410, or 400 `BadDeviceToken` / `DeviceTokenNotForTopic` /
`Unregistered`) and any pushkey that is not a hex device token. tuwunel deletes
those pushers; the app registers again on its next launch. A 5xx, a 429 or a
timeout is retried twice (5 s per attempt) and then dropped without rejecting.

**Checking it** from the host:

```bash
curl -s -X POST http://127.0.0.1:3001/_matrix/push/v1/notify \
  -H 'content-type: application/json' \
  -d '{"notification":{"event_id":"$test","room_id":"!r:id.agentpod.dev","counts":{"unread":1},
       "devices":[{"app_id":"dev.supermessage.ios.dev","pushkey":"<a sandbox token>"}]}}'
# {"rejected":[]} and a buzz on the debug build — or 404 if unconfigured.
journalctl -u agentpod-hub -n 50 --no-pager | grep push-gateway
```

---

### 7j. Calls with an agent (superdial)

A person can call a **bridge-mode** agent from SuperMessage desktop. What they say is transcribed
and posted as their own message, the agent answers it in the room's session like any message,
and the reply is spoken back. The media and speech run in **superdial-agent**, a container from
the `superdial` repository; the hub's part is everything that needs the agent's identity.
Settings: [DEPLOYMENT.md → superdial calls](./DEPLOYMENT.md#superdial-calls).

**The call device.** Each bridge agent gets a second Matrix device, `SUPERDIAL`, minted once by
appservice login (which logs nothing out) the first time somebody calls it, and reused after
that. Its access token is kept encrypted with `ENCRYPTION_KEY` in `superdial_call_devices`, and it
is the only Matrix credential superdial-agent ever holds for an agent: it never sees the
appservice token. The hub's own crypto device is untouched, and the hub reads only that device's
one-time-key counts from a transaction. Deleting a row makes the next call mint the device again,
which replaces its token.

**Joining and leaving.** When a person publishes `org.matrix.msc3401.call.member` in a bridge
agent's room, the hub asks superdial-agent to join (`PUT /v1/calls/{room_id}` on
`SUPERDIAL_AGENT_URL`) with the call device's token, the station's voice (its speech settings'
effective voice; `af_heart` if they cannot be read) and no fixed transcription language. When the
last person's membership is emptied, it asks superdial-agent to leave (`DELETE`). Both are
idempotent, so a hub restart in the middle of a call costs nothing. A call in a harness-mode
agent's room is ignored here and refused by SuperExchange's token service.

**Hanging up mid-turn.** superdial-agent stops the turn it was waiting for with
`POST /internal/superdial/turns/{turn_id}/cancel` (bearer `SUPERDIAL_AGENT_TOKEN`, body
`{"room_id"}`), which the hub maps to the session's `cancelTurn`; it answers `204` whether or not
it was running that turn, and stops nothing for a turn in another room. A harness that ignores
`session/cancel` keeps working and its answer still lands in the room, which is harmless.

**The membership check.** Before SuperExchange's token service mints a LiveKit token it asks
`POST /internal/superdial/membership` (bearer `SUPERDIAL_MEMBERSHIP_TOKEN`, body
`{"user_id", "room_id"}`). The hub answers `{"allowed": true, "agent_user_id", "station_id"}` for
someone joined to a bridge agent's room, read live from the homeserver as the agent, or
`{"allowed": false, "reason"}` with `calls_disabled`, `not_agent_room`, `harness_mode` or
`not_member`. A homeserver that cannot answer gets `503`, never an allow. superdial-agent asks
for its own token the same way, as the agent, and is allowed because the agent is in its room.

**Spoken turns.** A message with `dev.superdial.spoken` naming the room's own agent is prompted
with `[Spoken in a call, transcribed. Answer briefly, in plain sentences without markdown.]` in
front of the words. When the turn ends the room gets the answer as usual and superdial-agent gets
the whole text once, with `outcome` `ok` or `error`; no voice note is posted for it. A turn the
caller cancelled by hanging up ends silently: superdial-agent gets no reply (it has left the call),
and the room gets no error or "ended without a reply" notice, only the 👀 taken off. A reply that
superdial-agent answers `404` (the call ended first) is logged at debug and not retried. Messages that queued behind a turn and went to the agent together are
answered once: the last spoken one gets the text and the earlier ones are closed `cancelled`. A
typed message during a call is answered in the room only.

**Room power levels.** A person can publish their call membership only if the room lets members
send `org.matrix.msc3401.call.member` (and the newer `org.matrix.msc4143.rtc.member` and
`org.matrix.msc4143.rtc.slot`) at power level 0. Provisioning sets this on every new bridge room.
Existing rooms need it once, from the hub's directory on the host:

```sh
bun run scripts/superdial-call-power-levels.ts          # dry run: lists the rooms it would change
bun run scripts/superdial-call-power-levels.ts --apply  # writes m.room.power_levels as each room's agent
bun run scripts/superdial-call-power-levels.ts --room '!a:hs' --room '!b:hs'          # dry run, these rooms only
bun run scripts/superdial-call-power-levels.ts --room '!a:hs' --room '!b:hs' --apply  # writes these rooms only
```

`--room <room_id>` is repeatable and limits the dry run and `--apply` alike to the rooms named.
Quote room ids: they start with `!`. A named room that is not a bridge agent room is reported as
`FAIL … not a bridge agent room` and left alone, and the run exits 1. Any other argument is
refused (exit 2), so a mistyped option never widens a run to every room.

It is idempotent, changes nothing else in the power levels, and is a real operation on the
homeserver: run it inside an authorised session, after the dry run.

The `/internal/superdial/*` routes are for machines on the same host or Docker network. Do not
publish them on the hub's public hostname; their bearers are what hold if they are.

## 8. The superpipeline bridge

The bridge lets this hub **claim work from a superpipeline board** and run it on a station. It
claims by calling the board; the board calls back through three signed routes under `/public`,
mounted only when a Matrix bridge is configured: `POST /public/bridge/superpipeline/work`
(`work.available`, below), `POST /public/bridge/superpipeline/push` (gates, questions and the rest,
below) and `POST /public/bridge/superpipeline/events` (the event relay, below). The first two are
signed with `SUPERPIPELINE_PUSH_SECRET`, the third with `TREATY_RELAY_DELIVERY_SECRET`; each answers
503 when its secret is unset. All three verify `x-treaty-signature` (timestamp, `ce-id` and body, a
300 s window), and only that: a board's older `X-Superpipeline-Signature` (body only), which
SuperPipeline stopped sending in v0.0.37, is refused as unsigned (401).
`push rejected: bad x-treaty-signature` in the log is a delivery whose signature failed. All three
answer by the suite's receiver status contract:
2xx handled or permanently ignored (an event this hub does not take, a board whose chat has moved,
a board no roster row or dispatch here knows, such as one SuperExchange carries:
`{"ok":true,"status":"ignored"}`); **503** for a rostered board this hub has not mapped to a tenant
yet (no dispatch for it so far), so the board and the relay retry rather than drop it; **400** for a body that is not the event it names (treaty's guard refuses it). A hub with the bridge off claims nothing. See
[DEPLOYMENT.md → superpipeline bridge](./DEPLOYMENT.md#superpipeline-bridge) for the two variables
and the roster table behind them.

### Is it on?

The hub prints one line at boot, always, on or off:

```bash
journalctl -u agentpod-hub | grep 'superpipeline bridge:'
# superpipeline bridge: claiming as codex-mac, pi-vps
# superpipeline bridge: (disabled)
```

Then one `claiming` line per rostered agent with its board, station, mode and base URL — and
another whenever one is added, because the roster is reconciled on a tick rather than read once.

### Changing the roster

**Admin → Bridge in the console.** There is no environment variable and no restart:
`SUPERPIPELINE_BRIDGE_AGENTS` is gone, and the roster is the `bridge_agents` table. The bridge
brings its running loops into line with that table every ten seconds, so an agent added at noon
starts claiming at noon.

| What you do | What happens |
|---|---|
| Add an agent | A loop starts within a tick; `claiming` appears in the log |
| Disable or remove one | It **finishes the card it is holding**, then stops. `stop()` waits for the in-flight run — the abort signal never reaches it |
| Edit one, or replace a credential | The loop is stopped (draining as above) and rebuilt with the new settings |

An enabled bridge with nothing rostered says so, once per emptying rather than once per tick:

```bash
journalctl -u agentpod-hub | grep 'no agents are rostered'
```

That line replaces the boot-time refusal a malformed roster used to get. `validateConfig()` runs
before `initDatabase()` and cannot read the table; what it still refuses at boot is a missing
`SUPERPIPELINE_BASE_URL` or `ENCRYPTION_KEY`, the latter because every rostered credential is
encrypted with it.

Hermes background delegations and terminal jobs marked `notify_on_complete` keep their ACP
session, lease and heartbeat attached after the prompted turn ends. The bridge closes the run only
after Hermes' unsolicited wake has been quiet for `SUPERPIPELINE_BRIDGE_OWN_WORK_QUIET_MS`
(30 seconds by default: a wake turn's first reply can take longer than a few seconds, and closing early loses it). `SUPERPIPELINE_BRIDGE_OWN_WORK_TIMEOUT_MS` is the hard ceiling (30 minutes
by default); expiry blocks the run with its pending-work inventory instead of holding a station
forever. Both settings are positive integer milliseconds.

**A credential cannot be read back**, from the console or the API — the read surface answers
`hasToken` and `hasMcpToken` and nothing else. Rotating one is "replace", and it takes effect on
the next tick.

> **`ENABLE_SUPERPIPELINE_BRIDGE=1` does not turn it on.** `isBridgeEnabled()` compares against
> the literal lowercase string `"true"` — `1`, `TRUE` and `yes` all read as off. Boot
> validation uses the looser `getEnvBool`, so `=1` is the one value that passes validation
> *and* starts nothing; the boot line above is what tells you which happened.

### Related prior work, per board

When Superlibrary is configured (`SUPERLIBRARY_URL`), each claimed card's prompt gets a
**Related prior work** section: earlier work Superlibrary finds for the card, fetched with the
station's own agent token, so it shows only what that agent's roster may see. It is **on for every
board by default**. Switch it per board:

For an isolated transport, set `SUPERLIBRARY_AUDIENCE` to the exact registered HTTPS
Library resource identifier. Tokens use that audience while requests use
`SUPERLIBRARY_URL`. An unset audience preserves the existing URL-based default;
an invalid explicit audience is rejected. Token refusals never fall back to the
transport audience. Keep this trusted operator setting outside model inputs.

```bash
fleet bridge related-work brd_0000000000000001 off   # or: on
# PUT /api/admin/bridge/boards/:boardId {"relatedWork": false}
```

The next claim on the board reads the setting; no loop restarts. The section is best-effort: with
Superlibrary unconfigured, the board switched off, no agent principal on the station, or any
failure or a reply slower than 2.5 s, the section is left out and the claim goes ahead. Only when
it is on does the claim wait for it, at most 2.5 s before the session opens. When Superlibrary was
asked, the hub logs one line for the claim:

```bash
journalctl -u agentpod-hub | grep -E 'related prior work (attached|skipped)'
```

`attached` names the item ids, boards and outcomes (never titles or text); `skipped` names the
failure. Unconfigured, switched off or no principal logs nothing: nothing was asked.

### Library tools in the session (the node's MCP proxy)

A claiming agent can call the hub's MCP tools (`agentpod_link_artifact`, `agentpod_my_station`, …)
and Superlibrary's (`library_search`, `library_get`, `library_related`) for its whole session, as
**its own agent** (a station token, never a person), when its node runs the **loopback MCP proxy**
for its station. Turn it on per station from the hub — audited, applied without a restart, and
written back to the node's `mcpProxy.stations` so it survives one:

```bash
fleet mcp-proxy list                         # every station: eligible, declared, served, state
fleet mcp-proxy enable station_…             # or: enable --all-eligible [--node ID]
fleet mcp-proxy disable station_…
```

A node's config edited by hand (`"mcpProxy": { "stations": ["station_…"] }`) still works and needs
no migration: with nothing declared on the hub, what the node serves reads as `on`. A declaration
the node disagrees with reads as `drifted`; a served OpenClaw or Pi station as `ineffective`; ids the
node names that are not its adopted stations are listed under `unadoptedStations`.

The node binds `127.0.0.1` (never another interface), serves
`/stations/<stationId>/mcp/{hub,superlibrary}`, and gives each served station a random secret. The
secrets and the bound port persist in `mcp-proxy.json` beside the node config — owner-only (0600),
written by atomic rename, never logged and never sent to the hub — so a session kept open across a
node restart keeps a working URL. Rotate when that is not wanted; the old secret is refused (401)
from its next request, with no restart:

```bash
fleet mcp-proxy rotate station_…             # or: rotate --node ID; on the host: apn mcp-proxy rotate [station_…]
```

On each request the node mints (or reuses, until two minutes before
expiry) that station's token through the station-token exchange and forwards with it; the harness
holds only the loopback URL and the secret, which are worthless off the machine. A request with a
missing or wrong secret — including another station's — is refused and logged without it:

```bash
apn logs | grep 'mcp proxy'   # serving N station(s); refused …; no station token …
apn mcp-proxy status          # the stations served, and whether each has a persisted secret
```

The bridge asks for the proxy on every claim; the node injects the two servers into the harness's
`session/new` only for a named station whose harness takes HTTP MCP servers — **Hermes, Claude
Code, Codex, opencode, Muse and Kilo**; OpenClaw and Pi do not (their adapters declare `mcpCapabilities.http:
false`) — and tells the hub which it injected. The card prompt names `agentpod_link_artifact` and
the **Before you start … `library_search`** block exactly when both servers are in the session.
Requires `WORK_PLANE_AUDIENCES` to include Superlibrary's audience (DEPLOYMENT.md), or Superlibrary
refuses the token. A node advertises `mcp.proxy` (and, from v0.1.96, `mcp.proxy.manage`, which
`fleet mcp-proxy` needs) in its hello while the proxy is running — from v0.1.96 it runs even with no
stations, so one can be enabled without a restart.

### What the loop does, and how fast

None of these are configurable — they are constants in `services/bridge/`:

| Interval | Value | When |
|---|---|---|
| poll | 5s | after a cycle that found nothing to claim; a `work.available` push ends the wait early (below) |
| backoff | 30s | after a thrown cycle, and after `not-ready` or `released` — claim/release/claim is not a fix |
| heartbeat | 60s | while a card is being worked (superpipeline reclaims an unheartbeated run at 15 min) |
| turn timeout | 30 min | one prompt turn; on expiry the run is failed on the board and the session ended |

**One status halts a loop permanently: `foreign-run`** (superpipeline answered 403 `NOT_RUN_OWNER`).
The agent stops claiming and only a hub restart resumes it — there is no route or metric that
reports this, so `grep 'halting: a run belonged to another agent'` in the hub log is the only
signal. A lost lease (409 `STALE_LEASE`) is *not* a halt; it is ordinary and the loop claims again.

### Gates arrive by push; the sweep is the floor

Each board the roster names is subscribed to the hub's signed push route
(`$MANAGEMENT_API_PUBLIC_URL/public/bridge/superpipeline/push`, events `gate.pending`,
`elicitation.pending`, `delivery.pending`, `attention.pending`, `decision.reminded`,
`decision.escalated`, `gate.approval_recorded`, `decision.released`, `decision.pulled_back`,
`check.failed` and `check.overridden`, signed with
`SUPERPIPELINE_PUSH_SECRET`; the list is `PUSH_EVENTS` in `services/bridge/push-subscription.ts`) by the gate sweeper — at hub start and
again every five minutes, with the board's first rostered credential. Registration is an upsert, so
the refresh repairs a rebuilt board or a rotated secret. Nothing to run by hand:

```bash
journalctl -u agentpod-hub | grep 'push subscription'   # registered / refused, per board
journalctl -u agentpod-hub | grep 'gate projected'      # a push arriving, seconds after a gate opens
```

`push subscription skipped` means the secret is unset and every gate waits for the sweep (≤ 5 min).
Until 2026-10-07 no board was ever subscribed — superpipeline accepted the registration from a
person only — so every gate came by sweep.

**Work arrives by push too; the poll is the floor.** On the same start-and-every-five-minutes
refresh, each rostered agent registers its own push config on its board, with its own credential,
for `work.available` only, at `$MANAGEMENT_API_PUBLIC_URL/public/bridge/superpipeline/work` (signed
with `SUPERPIPELINE_PUSH_SECRET`). A separate url because superpipeline keys a config by agent and
url, so sharing the gate url would replace the board's chat subscription. When a board pushes
`work.available` (a card created, advanced, released, reclaimed or unblocked), every idle loop on
that board ends its 5s poll and claims at once; the board still decides which card each gets. The
route answers 200 `{"ok":true,"woken":<n>}` whether or not a loop was waiting. A wake never cuts a
30s backoff short, and a wake that lands mid-cycle skips the next idle wait once. The poll stays
underneath for a lost push or a hub with no public URL. A board whose chat has moved (below) is
still subscribed for work: its agents still claim here.

```bash
journalctl -u agentpod-hub | grep 'work.available subscription registered'   # once per board
journalctl -u agentpod-hub | grep 'claim loops woken'                         # a push arriving
```

**A third door, the suite's event relay.** A SuperPipeline deployment with `RELAY_URL` and
`RELAY_TOKEN` also publishes its events to the relay (NATS JetStream), which delivers those this hub
subscribes to at `$MANAGEMENT_API_PUBLIC_URL/public/bridge/superpipeline/events`, signed with
`TREATY_RELAY_DELIVERY_SECRET` (`x-treaty-signature`), as CloudEvents of type
`com.superjackfruit.superpipeline.<event>.v1` (a gate is `com.superjackfruit.superpipeline.gate.pending.v1`). Without the secret the route answers 503. It takes
all eleven decision events (the `PUSH_EVENTS` list above) and hands each to the same handler as the
push, after treaty's guard for that event; any other type is answered 200 and ignored. **An event
that arrives by both doors is acted on once.** Both carry one id per event, `<boardId>:<event seq>`
(`ce-id`), and the first door to claim it in `superpipeline_event_receipts` acts; the second answers
200 `{"status":"duplicate"}` and logs `decision already handled through the other door`. A failed
attempt gives its claim back, so the retry is acted on. Each handler is also idempotent on its own
key (the gate, the question, the notice), which covers a board that predates the shared id. An id
is believed on the push only when `x-treaty-signature` vouched for it. **With the secret set, the
relay is the only door for decisions:** the hub's push subscription carries none of the eleven (it
logs `decisions reach chat through the event relay; the push subscription carries none of them` at
start), and registers each board's config with an empty event list, which clears what an older hub
subscribed. The relay's filter must therefore carry all eleven, as the staging and production relays
do; a relay narrowed below that leaves the missing events to the sweep. The relay's own service config
for `elicitation.pending` (SuperToolkit's approval requests) is separate and stays. SuperPipeline
replaces a board's config on each sweep's registration, so a change reaches every board within five
minutes of a restart. If the relay is down, decisions wait for the sweep (≤ 5 min). A hub with no
relay secret keeps getting every decision by push. The log says which door posted a gate or a question:

```bash
journalctl -u agentpod-hub | grep 'gate projected' | grep -o 'via[^,}]*'   # push or event-relay
```

**A board whose chat has moved.** Board chat is moving to a separate communication service one board
at a time, and exactly one path serves a board. `BOARD_CHAT_MOVED_BOARDS` (comma-separated
SuperPipeline board ids; a malformed entry refuses the boot) lists the boards this hub no longer
serves. For each: nothing pushed or relayed for it is posted (both routes answer 200
`{"status":"moved"}`, so neither retries), it is not swept and not subscribed to push, a join in its
old room wakes nothing, and any answer typed or sent in its old room is logged and ignored, so a
stale card cannot resolve a decision twice. The hub asks the other service nothing. Once, the board's
old room is told that its chat has moved (recorded in `matrix_board_rooms.moved_notice_at`; a failed
send is tried again every five minutes). The gate sweep also closes every card the hub had posted
there and not yet settled (gates, delivery follow-ups and waiting cards, from `matrix_gate_events`,
`matrix_delivery_events` and `matrix_attention_events` where `outcome_posted_at` is null), once each, with
the `settled_elsewhere` outcome and a line saying it is answered in the board's new room; the board
is not asked. Unset, every board is served here as before. To move a
board back, remove it from the list and restart; the old notice stays in the room.

**Cards waiting on a person** (charter: waiting cards and broker approvals reach chat). A card
parked for `repeated-failure`, `blocked` or `not-authorised` is pushed as `attention.pending` and
listed at `GET /v1/boards/:id/attention/pending`; the hub posts `dev.superpipeline.attention.v2`
into the board room once per wait and records it in `matrix_attention_events` (migration 0123,
keyed by board, card and wait id; `outcome_posted_at` is the receipt's claim). An answer
(`attention.answer.v2`) is checked against the recorded options and sent as the person to the
board's `cards/:id/resume` or `cards/:id/archive` with `expectedWaitId`; `WAIT_CHANGED` closes the
card as settled elsewhere. The sweep posts what push missed and closes cards whose wait the board no
longer lists (`dev.superpipeline.attention.outcome.v1`, `settled_elsewhere`) — only after a read that
succeeded. Waiting cards count as decisions on the fleet Live Activity (`kind: attention`, no inline
buttons). Logs: `matrix-attention` (`waiting card projected`, `an attention.answer.v2 was refused`
with the reason, `superpipeline refused a waiting card answer` with the code) and `gate-sweep`
(`a waiting card reached its room only by sweep`, `settled a waiting card whose wait ended
elsewhere`).

**Unanswered decisions remind, then escalate** (charter, 2026-11-08). A stage's timeout is
superpipeline's: the four pending pushes carry `deadline: {remindAt?, escalateAt?}`, carried into the
envelopes as `deadline { remind_at?, escalate_at? }` (absent when none). When a deadline passes the
board pushes `decision.reminded` or `decision.escalated` (`decisionKind` gate | question | delivery |
attention, `decisionId` the gate, elicitation or wait id). The hub replies to the card it posted for
that decision — never to one it did not post (`unknown-card`), one already settled, or one outside
the board's room — once per decision and notice, claimed in `matrix_decision_notices` (migration
0124) before it is sent and released if the send fails, so the board's retry posts it.

- **Who is invited.** On `decision.escalated` the hub reads the workspace's people through the
  organization-plane directory it already uses (`GET /api/principals?kind=human`): the tenant's org
  (`tenants.external_id` for an `org-plane` tenant), role `owner` or `admin`, not suspended, with a
  linked Matrix identity. They are invited by the board's speaker, once per board and person
  (`matrix_escalation_invites`); someone who leaves is not invited again — delete their row to undo
  that. Someone already in the room counts as invited. A refused invite is forgotten and retried on
  the next escalation. A bootstrap tenant with no
  org has nobody to invite (logged).
- **One tenant or nobody.** A board known to several tenants (rostered or dispatched under more than
  one) is neither reminded nor escalated: `a board known to several tenants is never reminded or
  escalated` (once per board).
- **What admins see.** The notice is an `m.text` reply to the card with `suite_event_type`
  `dev.superpipeline.decision.escalated.v1` (or `…reminded.v1`) and `board_id`, `card_id`,
  `decision_kind`, `decision_id`, `waiting_since`, `escalated_at`, plus the card link. The board room
  is encrypted to joined members, so when an invited admin's join is seen (`decision-repost.ts`):
  - each open escalated card is **moved below**. The board is read fresh (the sweeps' own reads), the
    card is rebuilt by the same builders and posted again, and the decision's record
    (`matrix_gate_events` / `_elicitation_` / `_delivery_` / `_attention_events`) has only its event id
    moved to the new message. That happens only if the board still offers the same options under the
    same subject, and only while the record still points at the old card and is unsettled.
    Options, subject binding, wait id and the receipt's claim are unchanged, so answers are judged as
    before; an answer to the old card fails the reference check (`reference-mismatch`). The old card
    gets a *Moved below* reply; a copy that lost a race to an answer says it does not count. The fleet
    Live Activity's decision is noted again with the new event, so a phone's answer references the
    copy that counts.
  - then the escalation notice is posted again, in reply to the new card.
  - Once per invitee's join, and nothing for an escalation posted again after that admin joined (by
    the join's `origin_server_ts`; `matrix_decision_notices.reposted_at`, `card_moved_at`). Each
    escalation is claimed before the work and given back if a send fails; the gate sweep finishes
    what a join left owed (`matrix_escalation_invites.reposted_at` null), at most five passes per join,
    without moving a card twice. A board that cannot be read gets the notice alone. Logs: `moved an escalated card below for an admin who joined`, `an
    escalated card was not moved`, `could not read a board to move its escalated cards`.
- **An expired subject** closes its gate as `expired`; the sweep settles the room card with the
  `Expired — …` receipt (`decision: "expired"`, `decided_by: null`).
- **A cancelled gate** (its card moved by hand or archived while the review was pending; the board
  reads the gate as `cancelled` and sends no event): the sweep settles the room card with treaty's
  `Cancelled — …` receipt (`decision: "cancelled"`, `decided_by: null`), once. A cancelled gate the
  hub never posted is never posted.

Logs: `matrix-decision-notices` (`a decision reminded`, `a decision escalated to the workspace admins`
with `admins` and `invited`, `an escalation could not invite a workspace admin`) and
`superpipeline-push` (`decision timeout handled` with the status).

**SuperToolkit approval requests** arrive on `elicitation.pending` with an empty card and an
`apr_…` id, and are posted and answered like any subject-bound question — the room shows the
request's preview, never a card link. superpipeline refuses `allow_once` from anyone but a workspace
owner or admin (`WORKSPACE_ADMIN_REQUIRED`), which the room says in words. The hub carries only a
person's answer to one (an agent's is dropped, logged `a non-human principal tried to answer an approval
request`), never offers or carries an approval when no subject could be shown, and a typed reply goes to
an agent's question open in the same room before it goes to an approval request. They are not on the
fleet Live Activity: no question is.

They reach chat only with the **decision relay** (`SUPERPIPELINE_RELAY_CREDENTIAL_FILE`,
`docs/DEPLOYMENT.md`): SuperPipeline lists and pushes them only to a service holding
`approval-requests:relay`. With it, each board of the relay's workspace gets a second push config,
registered by the relay service for `elicitation.pending` only, and the question sweep reads those
boards' `elicitations/pending` with the relay token. Other workspaces' boards keep their agent
credential. The relay is decided once per board for the tenant the hub projects into, and a board
known to more than one tenant here (rostered or dispatched under several) never gets it — logged once,
`a board known to several tenants never gets the relay`. A pushed approval request is posted only
when that same check passes for the tenant the push is routed to; otherwise it is dropped
(`an approval request was pushed for a board the relay does not serve here`). A relay read that is
refused falls back to the agent's credential for card questions (`the relay could not read a board's
questions`); a 401/403 makes the relay exchange a fresh token, a refused exchange is retried after a
minute, and an agent's read never settles a posted approval request, since it cannot list one. Logs: `superpipeline-relay` (`… is
unset; SuperToolkit approval requests will not reach chat` once at start, `could not exchange the
relay credential`, `has no tenant on this hub`) and `gate-sweep` (`relay push subscription
registered`; a refusal is `push subscription refused` with `relay:` in the error).

### When the agent reports for itself

Give a roster entry an `mcpToken` and its harness gets superpipeline's own MCP tools inside the
session — it can add a reference, block on a question, or complete the card itself. Configure it
and check it is working by looking for the status:

```bash
journalctl -u agentpod-hub | grep 'the agent reported for itself'
```

What happens: the credential rides ACP's `session/new`, per session. Nothing is written to the
station's disk, nothing is persisted, and neither the session row nor the transcript in the
console contains it — so there is nothing to rotate on the station and nothing to clean up when
a session ends. Hermes does not *declare* `mcpCapabilities` at `initialize` and registers the
servers anyway, so AgentPod sends them unconditionally; a harness that ignores the field simply
has no board tools and the bridge remains its only voice.

The bridge still sends its own `complete` afterwards, and when the agent got there first
superpipeline answers `409 STALE_LEASE` — the same code as a lease reclaimed out from under us.
So the bridge re-reads the run: ended with `completed`, `submitted` or `blocked` is the agent
having reported (dispatch status `self-reported`, ledger `reported`); `reclaimed` or `released`
is still a lost lease, and so is a run that cannot be re-read at all. That fallback is also the
safety net for a registration that silently failed: the card still finishes.

Mint the token **run-only**, from superpipeline's Workspace → Agents tab. See
[DEPLOYMENT.md → superpipeline bridge](./DEPLOYMENT.md#superpipeline-bridge) for why it must not
be the roster `token`.

### Card comments in the prompt

A board with card comments carries the card's newest comments (at most 20, at most 16 KB of
text, oldest first) on `GET /runs/:runId`, and the bridge renders them into the prompt
(`card-prompt/4`) as **Comments on this card**: each one quoted under its author, whether a
person or an agent wrote it, and its UTC time, with a count of older comments left out. Deleted
comments and any row the bridge cannot read are dropped, never fatal to the dispatch.

**At claim only.** The prompt is assembled once, when the card is claimed. A comment posted while
the agent works is **not** delivered into the running session — a dispatch is one ACP turn and the
bridge has no channel into a turn in progress. Instead, an agent with board tools (an `mcpToken`)
is told in the prompt to call `superpipeline_list_comments` before it reports its outcome, and to
answer with `superpipeline_post_comment`. An agent without board tools reads only what was there
at claim.

**Older boards.** A superpipeline that predates comments sends no `comments` field; the prompt then
renders exactly as `card-prompt/3` did — no section, and no mention of the comment tools that
server does not have. Nothing to configure in either direction.

### A permission wait survives a restart

A board-dispatched harness permission waits for the earlier of the agent's `permissionWaitMs` and
its request's `harness-permission/v1` expiry (30 minutes from the ask). The wait is recorded on the
dispatch row (`permission_session_id`, `permission_request_seq`, `permission_wait_until`, migration
0124) and cleared when it ends. The harness's request lives in the process that drove the session, so
after a hub restart nothing can answer it: on its next claim cycle, before claiming, each agent ends
any wait its previous process left — the board is told `fail` (so the question is asked again on the
next attempt), the session is ended, and the row is `abandoned` with a reason naming the restart.
A board that cannot be reached keeps the row for the next cycle. Log: `ended a permission wait a
restart cut short`.

**A card a Salaam station cannot run is blocked, once.** A strict Salaam station runs only cards
whose spec carries `salaam: { version: 1, plan }`. A card without one, or with an invalid plan, is
blocked on the board (it waits on a person, with the reason) instead of being handed back, since
the same card would be refused on every claim. Add or fix the plan and resume the card (`supi
resume`). No session opened, so no ledger row is written. Log: `the card cannot run as written; it
waits on a person`. If the board refuses the block, the claim is handed back as before.

**A board that does not answer does not end a strict run.** A Salaam run heartbeats its board
lease before every renewal. A 5xx or a timed-out call (a SuperPipeline redeploy answers 502) says
nothing about the lease: the heartbeat is retried after 1, 2 and 4 seconds, and if the board is
still down the drive fails with the session kept, so the next cycle drives the same run again.
Only a lease the board refuses (`STALE_LEASE`, `NOT_RUN_OWNER`) stops the work and ends the
session. Log: `salaam work: heartbeat retry`.

**A strict run whose session is gone is never re-driven.** Once its session has ended, a run
cannot read a fresh protected completion, so it can never report. On the next cycle the bridge
reads the board: a report the board already took (its reply was lost) is acknowledged from the
board's record and the row reads `reported`; anything else (no report intent yet, a saved intent
the board never took, or a card someone moved) is settled when Salaam proves its effects, and
otherwise `parked` for an operator, with the card told once. A board that does not answer leaves
the row `working` for the next cycle. Log: `salaam work: parked`.

### Reading `bridge_dispatches`

There is no API for the ledger — Postgres is the read path. One row per claimed run, keyed
`(external_source, external_run_id)`; `external_source` is always `superpipeline`.

| `outcome` | Means |
|---|---|
| `working` | claimed, nothing concluded yet. A re-claim of the same run updates the lease in place rather than adding a row |
| `produced` | **the work finished and the handoff is recorded, but the board has not been told.** This is the replayable state: the next claim of the same card reports the stored output without re-running the harness |
| `reported` | the board knows; nothing left to replay |
| `released` | the claim was handed back **before any ACP session opened**, so the workspace cannot have been touched. Unpenalised |
| `abandoned` | the run stopped *after* it started — a permission question that went unanswered, a turn timeout, a failure, or a release the board refused. The workspace may hold partial work, so nothing is replayed |
| `parked` | a strict Salaam run that can no longer be driven (its execution revoked or its session gone before the board took a report), kept for operator reconciliation. It no longer holds the roster's concurrency, and its settlement is offered again every 10 minutes |

`released` vs `abandoned` is the distinction worth keeping straight: it is the only record of
whether a workspace was touched, and `acp_run_id` cannot carry it (that column is only written
once the first ACP event arrives).

Two id spaces meet in this table and must never be confused: `external_run_id` is superpipeline's
`run_…`, and `acp_run_id` is AgentPod's own `attempt_<uuid>` — one prompt-turn on a station,
minted locally. A claimed card takes as many attempts as the work takes. Both directions are
enforced in the database, not just in code: `acp_runs.id` must start `attempt_`, and both
tables refuse an `external_run_id` that starts `attempt_`.

Every row carries `tenant_id`, and every ledger read and write is built through
`tenantScope()`, which binds the tenant as the *first* predicate and refuses a tenant id that
is not AgentPod's own `fleet_<20 hex>` grammar — a superpipeline `tnt_…` cannot become a predicate
here. The tenant comes from the request: the hub maps the token's `org` to its own `fleet_…`
tenant (`tenantForOrg`, which creates it on first sight), and a dispatch takes the tenant of the
roster row it runs under.

The two coalescing counters on each row, `events_received` and `activities_posted`, answer
"is the transcript being projected, and by how much" — the query and how to read a `NULL`
are under [Troubleshooting](#9-troubleshooting).

---

## 9. Troubleshooting

**Node not appearing online after enroll:**
- Check `apn logs -f` on the host for connection errors.
- Confirm `PROVISIONING_HUB_URL` or `--hub` URL is reachable from the host (not `127.0.0.1`).
- Check the hub log: `journalctl -u agentpod-hub -n 50 --no-pager`.

**Terminal disconnects and does not reconnect:**
- The node-agent holds the PTY master; a node-agent restart will lose unattached sessions.
- Ensure `agentpod-node` is running (`apn status`).

**Provisioned container does not auto-enroll:**
- Confirm `PROVISIONING_HUB_URL` is set to the container-reachable hub URL (not `127.0.0.1`).
- Check `ENABLE_DOCKER_PROVISIONING=true` in `/etc/agentpod/hub.env`.
- Check hub log for `"Provisioners registered: docker…"` on startup.

**Hub refuses to boot naming `FLY_API_TOKEN`:**
- `❌ CONFIGURATION VALIDATION FAILED` with `FLY_API_TOKEN` means `ENABLE_FLY_PROVISIONING=true` with no token. That is deliberate, not a bug — the alternative is a hub that boots, offers Fly in the New Runtime dialog, and fails on a user's first provision.
- The token must be **org-scoped** (`flyctl tokens create org <org> --expiry 720h`). App-scoped deploy tokens cannot create apps, and this driver creates one per runtime.
- Strip the `FlyV1 ` prefix flyctl prints. Fly was measured on 2026-08-13 to accept the doubled prefix, so this will not fail loudly — it is just wrong.

**A Fly runtime never comes online:**
- `flyctl logs -a agentpod-rt-<id>`. `[fly] FATAL: /data is not mounted.` means the volume did not attach — check `flyctl volumes list -a <app>`. The wrapper refuses to run rather than write the workspace to a rootfs Fly wipes on the next stop.
- `exec format error` means an arm64 image. Rebuild with `--platform linux/amd64` (see `fly/node-image/README.md`).
- A pull failure means the resolved image (`NODE_AGENT_FLY_OPENCODE_IMAGE` / `NODE_AGENT_FLY_PI_IMAGE`, else the un-scoped `NODE_AGENT_OPENCODE_IMAGE` / `NODE_AGENT_PI_IMAGE`) is a bare local tag such as `agentpod-node-opencode:local`, or the registry package is private. Fly pulls anonymously from a registry and has no access to your Docker host. The hub prints a `⚠️ WARNING` at boot for exactly this, per harness — check the startup log before assuming Fly is at fault.
- A runtime created with the **Generic** harness cannot come up at all: no harness-less Fly image is published. Create it as OpenCode or Pi.
- The machine can be `started` and the runtime still not online: the node-agent has to reach the hub *from Fly*, so `PROVISIONING_HUB_URL` must be a public URL, never `127.0.0.1`.

**Provisioning fails with "legacy or non-paid plan":**
- `FLY_REGION` names a region this account's plan does not cover. Measured 2026-08-12: `bom` refused, `sin` accepted, same account, same token. Set `FLY_REGION` to a region the plan allows or upgrade the Fly organisation.

**Provisioning fails with an app-creation error:**
- The token is app-scoped. This driver creates one app per runtime, which needs an org-scoped token: `flyctl tokens create org <org>`.

**A Fly station's Health panel shows a near-empty workspace:**
- Expected, and the files are fine — see [Known wrong number](#known-wrong-number-workspace-size-on-the-health-panel) above. Confirm with the Files tab or `ls -la /workspace` in the Terminal.

**A Fly runtime is `stopped` but still billing:**
- Also expected. A stopped Fly machine still bills its rootfs, and the volume bills for as long as the **app** exists. Only **Destroy** ends the charge. `flyctl apps list` shows what is still there.

**Is the superpipeline bridge's coalescing working, and by how much?**

The bridge projects a harness's ACP transcript into board activities, and it must not do so 1:1 — one trivial prompt was measured at 57 events from Codex and 1,051 from Hermes, so a harness that streams token by token would otherwise fire a thousand POSTs at a board for one instruction. Every dispatch records both ends of its own transcript, so the question is answerable from the hub alone:

```sql
SELECT external_run_id, external_card_id, outcome,
       events_received, activities_posted,
       round(events_received::numeric / nullif(activities_posted, 0), 1) AS events_per_activity
FROM bridge_dispatches
WHERE events_received IS NOT NULL
ORDER BY started_at DESC
LIMIT 20;
```

- **`events_per_activity` near 1** on a chatty harness means coalescing is not happening — the board is being posted to once per chunk.
- **`activities_posted = 0`** with a non-zero `events_received` means the whole transcript projected to nothing and the board saw silence. The hub log line for that run lists the event kinds that had no projection.
- **Both columns `NULL`** is not zero: nobody counted. The run never opened a session (a claim handed straight back, or a replay of a prior run's recorded output), or it predates this being measured at all.

The same two numbers appear once per worked card in the hub log — `journalctl -u agentpod-hub | grep 'coalesced the transcript'` — with the run, card, station and attempt ids. One line per card, never per event, and it carries no card content, prompt or harness output.

**A card on the board is sitting in `input-required`:**

The agent asked for permission and is waiting for a person. The question is on the card, with the options the harness offered; answering it in superpipeline moves the card back to `working` and the same run — which never let go of the card, and has been heartbeating the whole time — carries on with the answer.

- **Only a human can answer it.** superpipeline refuses an agent token on the answer route and separately refuses the asking agent's own identity, so no amount of hub configuration will make the bridge answer its own question.
- **The wait is bounded**, by the agent's **Permission wait** under Admin → Bridge (default 30 minutes) — *not* by superpipeline's 15-minute reclaim, which never fires here because the run keeps heartbeating. When it runs out the run is failed with a reason naming the wait, the card is re-queued with a failure count, and the next attempt asks again. A card that keeps going unanswered eventually trips superpipeline's circuit breaker and parks for a human.
- **The mode is an EDIT policy, not an execution policy.** `full-auto` never asks. `accept-edits` auto-approves edits in the workspace. `ask` asks about edits. What none of them do is gate a command: across every session this hub has run, 254 `execute` tool calls produced **zero** permission requests, while all 27 requests ever seen were edits. The hub parks an `execute` request for a human correctly — no harness has ever sent one. Assume an agent you dispatch can run commands unasked, whatever the mode says (agentpod#637).
- `journalctl -u agentpod-hub | grep -E 'permission request'` shows both ends: `a human answered a permission request` with the option that was chosen, and `a permission request went unanswered` with the reason.

**Hub startup fails with migration error:**
- Confirm `DATABASE_URL` is correct and Postgres is running: `systemctl status postgresql`.
- Run migrations manually: `cd /opt/agentpod/apps/hub && bun run db:migrate`.

## 10. Telemetry

The hub and node-agent export OpenTelemetry over OTLP/HTTP to the host collector, normally
`http://127.0.0.1:4318`, when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. Unset, or with
`OTEL_SDK_DISABLED=true`, nothing is loaded and nothing changes. Export never blocks: each
process has a bounded queue (2048 spans) that drops and counts what it cannot send as
`otel.spans.dropped`, which a Prometheus gateway exposes as `otel_spans_dropped_total`
(labelled by `service.name`: `agentpod-hub` or `agentpod-node-agent`). No prompt, message or
tool content goes into any span.

### Hub

The hub reads the variables from `/etc/agentpod/hub.env` and exports traces, metrics and logs.

- Every claimed superpipeline run is one trace with a `dispatch` root span. The standard
  agent spans (`attempt`, `turn`, `tool_call`, `permission`) are built from the ACP
  events the hub already stores. They carry ids and sequence numbers, never content.
  The transcript stays in `acp_events`.
- Tuning, all optional: `OTEL_LOGS_EXPORTER=none` stops exporting log records (traces and
  metrics continue); `OTEL_BSP_MAX_QUEUE_SIZE` sets the span and log queue (default 2048);
  `OTEL_EXPORTER_OTLP_TIMEOUT` sets the per-export timeout in milliseconds (default 10000).
- Metrics, with explicit dimensions only (no run, attempt or station ids):
  `bridge.dispatches{dispatch.status}`, `http.server.request.duration`
  (`http.request.method`, `http.route`, `http.response.status_code`), and
  `otel.spans.dropped`.
- The boot line says which state the hub is in: `telemetry: exporting OTLP to <endpoint>` or
  `telemetry: (disabled)`. A malformed endpoint, such as one with no scheme
  (`127.0.0.1:4318` instead of `http://127.0.0.1:4318`), does not stop the hub: it logs a
  `telemetry: disabled, could not start the exporters` warning and runs with telemetry off.
- `AGENTPOD_ACP_TRACE_META=false` stops the hub sending `_meta.traceparent` on ACP
  `session/new` and `session/prompt`, for a harness that rejects the key. It takes
  effect on the next hub restart, and no node-agent needs to change.

### node-agent

node-agent exports traces and metrics. It emits a SERVER span per broker verb that arrives
carrying `_meta` (continuing the hub's trace; a node never starts traces of its own),
`acp.forward session/new` and `acp.forward session/prompt` PRODUCER spans where it hands the
trace context to the harness, and the `otel.spans.dropped` counter. `acp.attach` and
`term.attach` verb spans last for the whole stream, so they export only when it ends.

Configure it with commands, not by editing files. Linux nodes read the variables from
`/etc/agentpod-node/otel.env` (system service) or `~/.config/agentpod-node/otel.env` (user
service); the commands below are the only supported way to change it.

- **The file.** `apn service install` writes `otel.env` as a commented template (mode 0644)
  documenting every variable node-agent honours: the endpoint, `OTEL_SDK_DISABLED`, the
  sampler (`OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG`), `OTEL_EXPORTER_OTLP_HEADERS`, the
  metrics timeout (`OTEL_EXPORTER_OTLP_METRICS_TIMEOUT`, or `OTEL_EXPORTER_OTLP_TIMEOUT`, which
  sets the metrics timeout only; traces keep a fixed 10 s) and `OTEL_RESOURCE_ATTRIBUTES` (extra
  attributes; `service.name`, `service.version` and `host.name` stay node-agent's own, so
  `OTEL_SERVICE_NAME` has no effect). It enables nothing, and it is written only if the file is absent; an
  existing file is never overwritten.
- **The unit heals itself.** A unit installed before the file hook existed has no
  `EnvironmentFile=` line, so it would never read `otel.env`. When node-agent is the
  `agentpod-node` systemd service it re-renders its own unit from the current template on
  every service start and before applying `telemetry.set`; nobody runs `apn service install`
  by hand. It rewrites only when the installed unit equals a known agentpod-node template
  (the current one, or the one before the env-file hook), ignoring trailing whitespace. The
  system unit's `User=`/`Group=` lines are kept, the binary path comes from the installed
  `ExecStart=`, and drop-ins (`agentpod-node.service.d/`) are never touched. A unit with any
  other manual edit is left alone and reported as drifted. A rewrite is atomic (a symlinked unit is
  treated as drifted and never replaced), followed by
  `systemctl daemon-reload`; if the reload fails the original file is restored and the node
  reports `error`. Otherwise the node then exits once so systemd restarts it into the new
  unit. A marker file `unit.sha256` in the node's config directory (`~/.config/agentpod-node/`,
  which for a root system unit is `/root/.config/agentpod-node/`, not `/etc/agentpod-node`)
  records the last unit written (before the rewrite); if the same rewrite is needed again (it did not take
  effect), the node reports `error` instead of restarting again. At service start that error
  is only logged (in the journal); `fleet nodes telemetry` and a set report it. The marker is
  removed once the unit is current (a listing or status check never removes it).
- **On the node.** `apn telemetry status [--json]` shows the config path, the endpoint,
  enabled or disabled, and whether the collector answers (one short GET of
  `<endpoint>/v1/traces`; any HTTP reply counts). `apn telemetry enable --endpoint <url>`
  and `apn telemetry disable` rewrite the file atomically and restart the service.
  `apn enroll --otlp-endpoint <url>` sets the endpoint at install time.
- **From the fleet, no SSH.** `fleet nodes telemetry` lists each node's setting.
  `fleet nodes telemetry [--node NAME|ID ...] --endpoint <url>` or `--off` sets it on every
  node, or only the named ones (repeatable). The hub asks each node in turn
  (`GET`/`POST /api/nodes/telemetry`) and the node applies it through the same code as
  `apn telemetry`. Offline nodes are listed; for a set they count as not applied, so the
  exit status is 1, as it is for a failed or unsupported node. Listing does not fail on
  offline nodes, but does on unsupported ones. When a node is still exporting to an older
  endpoint than its file says (it has not restarted yet), the listing adds
  `(running <endpoint> until restart)`, only when a restart would apply the configured
  endpoint, so not for a drifted or errored unit.
- **Unit state.** The listing shows `unit: <state>` as a dry run, so it reads `current` (the
  unit reads `otel.env`), `stale` (an old template; it is re-rendered on the next set or
  restart), `drifted (manual edits)` (the unit has edits node-agent will not overwrite; fix it
  by hand or with a drop-in) or `error: <detail>` (the heal failed or did not take effect; a unit stopped by the loop guard
  shows here, not as `stale`).
  `reconciled` (re-rendered just now; the node restarts once) appears only in the result of a
  set. Nodes that cannot be checked (containers, fixed-image nodes, hand-started `apn run`,
  macOS) answer `unsupported` and show no `unit:` part, as do nodes that predate the field.
  The node itself reports `n/a` when the unit check does not apply.
- **Restarts.** A node restarts itself only when the file's content actually changed
  (`changed`, with `restarting`); re-applying the same setting reports `unchanged` and
  restarts nothing. Only the node-agent restarts: harnesses that run as their own services
  keep running, but live terminal and ACP sessions on that node are dropped and have to
  reconnect.
- **Guards.** The routes are admin-only (any other account gets 403, and the CLI says
  "admin role required"). Every node asked is recorded in the hub admin audit log as
  `node_telemetry_update` with the endpoint (or `off`) and the result. The endpoint must be
  an `http` or `https` URL with a host; the hub (400) and the node both refuse whitespace,
  control and non-ASCII characters, any of `=` `"` `'` `` ` `` `\` `$` `#`, and embedded
  credentials (`user:pass@`). The node writes only its known keys and refuses anything else,
  leaving the file untouched.
- **Older nodes.** A node that predates this verb shows `unsupported` (with "run
  `fleet nodes update`") rather than failing silently; roll it with `fleet nodes update`,
  then set telemetry again.
- **Only the systemd service.** A node answers `unsupported`, writes nothing and does not
  restart unless it is running as the `agentpod-node` systemd service (it checks its own
  cgroup, which also tells it whether the system or the user file is the one its unit
  reads). That covers container and fixed-image nodes (Cloudflare, Modal, Fly, docker) and a
  hand-started `apn run` (tmux, nohup), which nothing would restart. The hub does not even
  ask a node whose runtime boots from a fixed image: it reports `unsupported` ("node boots
  from a fixed image; telemetry is configured in the image/substrate") and audits nothing.
  Set `OTEL_EXPORTER_OTLP_ENDPOINT` in the image or substrate environment instead.
- **macOS.** launchd has no env-file hook, so telemetry cannot be configured on macOS nodes:
  `apn telemetry` refuses, and the fleet shows `unsupported`.

Only hosts with a collector (infra, foxtrot) need an endpoint.

With the collector down, otel-go logs one line per failed export (at most about every 2 s
while spans are flowing); the node keeps working and the queue drops what it cannot send.

---

## 11. The organization plane is the only issuer

The hub moved onto the organization plane at the P4 cutover: `ORG_PLANE_*` set, every
`user.id` column rewritten to the human's `prn_` by the one-off script `scripts/rewrite-user-ids.ts`,
and a 7-day rollback window during which the hub's own auth tables stayed, read-only (design §8).

That window is closed. Migration `0096_drop_hub_auth` dropped the hub's Better Auth tables
(`user`, `session`, `account`, `verification`, `jwks`), its issuer tables (`device_credentials`,
`service_credentials`, `service_signing_keys`, `oauth_codes`) and its copy of the principals
(`principals`, `principal_identities`, `principal_grants`, `organizations`). The rewrite script
went with them: its `--reverse` needed `"user"` and `principal_identities`, so **there is no
rollback to the hub's own issuer any more.**

The migration refuses to run, dropping nothing, unless the rewrite ran: it raises if any of the
23 rewritten columns still holds a non-`prn_` value, or if `legacy_user_principals` is empty
while `principal_identities` holds Better Auth identities. A hub that boots against a
database the rewrite missed fails at migration time with the table and column named.
`user_id_rewrites` (the rewrite's per-row record) stays, frozen.

What this means for an operator:

- **`ORG_PLANE_*` is required.** All five (`ORG_PLANE_ISSUER`, `ORG_PLANE_JWKS_URL`,
  `ORG_PLANE_AUDIENCE`, `ORG_PLANE_URL`, `ORG_PLANE_SERVICE_CREDENTIAL_FILE`); a hub missing any
  of them refuses to boot and names each one. See `docs/DEPLOYMENT.md`, "Organization plane".
- **People, agents, grants and suspension are managed at the plane's pages.** The hub's
  `/api/admin/users*`, `/api/admin/settings/signup*`, `/api/admin/grants*`,
  `/api/admin/service-principals*` and `/api/admin/principals/:id/{suspend,restore}` answer
  `410 { error: "managed_by_org_plane", url }`; every `/api/auth/*` route answers
  `410 { error: "issuer_moved", issuer }` (the device inventory: `managed_by_org_plane`).
- **Two authorities** (workspace authority spec, `docs/superpowers/specs/2026-10-22-workspace-authority-design.md`):
  - **Workspace admin** — an `owner` or `admin` of the workspace the token names (the plane's
    `orgRole` claim, read on every request; a token without it is a member). Enrolling, removing,
    updating and setting telemetry on nodes, agents and station assignment, the bridge roster and
    board links, station forge access, workspace stats and the workspace's audit log. Granted and
    revoked at the plane's pages, like membership; nothing to do on the hub.
  - **Hub operator** — an owner or admin of the hub's home workspace (the workspace that owns
    its service credential), or a seat in `hub_operators`: the hub-wide provider settings
    (`/api/admin/settings*`: transcription, speech) and reading every workspace's audit log. It
    is **not** an admin of any workspace by itself. The static `API_TOKEN` is both (hub operator,
    and admin of the bootstrap workspace).
- **Who operates the hub** needs no setting on a self-hosted hub: the owners and admins of the
  workspace that owns the hub's service credential (learned from the plane at boot — log line
  `hub home workspace learned`; plane down means nobody derived until a retry succeeds;
  `HUB_OPERATORS` and the optional `HUB_HOME_ORG` pin are in `DEPLOYMENT.md` §4, "Hub operators").
  Promote or demote them at the plane. **Extra operators** outside that workspace are set by
  `HUB_OPERATORS` in `hub.env`: a comma-separated list of `prn_…` ids reconciled into `hub_operators` at
  every boot — listed principals are added, unlisted ones removed. To add or remove an operator,
  edit the list and restart the hub; nobody opens psql. Unset leaves the table as it is; a
  malformed entry stops the boot, naming it. The boot log prints
  `HUB_OPERATORS reconciled: +N -M`.
- **Whom the hub invites to a person's rooms** is the plane's answer: the hub reads a person's
  Matrix id with `GET /api/principals/:id/identities?system=matrix` (contract §3.5), cached
  60 s. A person whose Matrix id is not linked at the plane is not invited until it is.
- Every hub holds a shared, session-level advisory lock on its database from boot until it
  exits: key `(1095782212, 1)` (`0x41504F44`, "APOD"), visible in `pg_locks` as
  `locktype = 'advisory' AND classid = 1095782212 AND objid = 1`
  (`apps/hub/src/db/hub-running-lock.ts`). A maintenance script that must not run under a live
  hub takes it exclusively with `pg_try_advisory_lock` and refuses when it cannot; a hub that
  finds it held exclusively refuses to boot.
- `legacy_user_principals` (pre-cutover user id → `prn_`) is permanent: other planes recorded
  hub user ids before the cutover, and `GET /api/evidence/principals/:id` still resolves them.

---

## 12. Forge API access

A station's agent can be given scoped access to a forge's **API** (issues, pull requests, comments,
reviews) for named repositories. This is separate from [git identity](https://docs.agentpod.dev/use/stations/#git-identity): SSH keeps
carrying git, and neither grant ever creates the other.

```sh
fleet stations forge-api list   --station <stationId>
fleet stations forge-api grant  --station <stationId> --provider forgejo \
    --instance https://forge.example --repo org/repo --preset issues
fleet stations forge-api verify --station <stationId> --grant <grantId>
fleet stations forge-api rotate --station <stationId> --grant <grantId>
fleet stations forge-api policy --station <stationId> --grant <grantId> --preset issues \
    --rule 'deny: DELETE /repos/**'
fleet stations forge-api revoke --station <stationId> --grant <grantId>
```

**The agent never holds the token.** The station's broker (`stk`) holds the credential and adds it
to the requests its policy allows, whichever client the agent uses (`tea`, `gh`, `curl`, an MCP
server). The hub delivers the credential **sealed** to the station's broker key. For a supplied or
app grant the hub relays ciphertext it cannot open; for a minted grant it holds the token briefly
between minting and sealing (see Limits).

**Workspace admin only.** Every verb except `list` needs workspace admin (owner or admin of the
station's workspace) **and** the control pair's reach over the station's agent; owning the station
is not enough (403 `workspace_admin_required`). `list` is any member of the workspace. An agent must not, and
cannot, grant itself access. The forge account is never taken from the request: a minted grant is
for the station's occupying agent, a supplied or app grant for the `--expect-login` you declare.
A minted grant on a station with no occupant is refused (409); a supplied or app grant does not
need one.

**Three credential modes.**

| Mode | What it is | Where the credential comes from |
|---|---|---|
| `minted` (default) | The agent's own forge account | The hub mints a token, limited to the listed repositories, on its configured forge |
| `supplied` | A machine account you made by hand (a GitHub PAT, for instance) | You, on stdin |
| `app` | A GitHub App installation, acting as the bot | You, on stdin: `app_id=…`, `installation_id=…`, `private_key=…` lines |

Today the hub accepts Forgejo `minted` (only on its configured forge) and `supplied`, and GitHub
`app` and `supplied`. Gitea and Bitbucket are refused until their adapters exist.

A supplied or app credential is **never a flag** (there is no `--token`). It is read from stdin,
sealed on your machine to the station's broker key (fetched once from the hub, before anything is
created), and only the sealed envelope is sent:

```sh
pbpaste | fleet stations forge-api grant --station <stationId> --provider github \
    --instance https://github.com --repo org/repo --mode supplied --expect-login octo-bot
```

If the grant is created but the envelope does not arrive, the CLI names the grant: re-send with
`fleet stations forge-api secret --station <stationId> --grant <grantId>` (add `--mode app` for an
App's fields). A sealed credential the station does not acknowledge within 24 hours is discarded.

**Policy.** A grant names its repositories and a preset: `read`, `issues`, `pull-requests`
(no merge), `maintain`, or `none` (start from nothing). `--rule 'allow: METHOD /path'` and
`--rule 'deny: METHOD /path'` add to it, repeatable; a rule with a body condition goes in
`--rules-file`, a JSON array such as
`[{"allow": "PATCH /repos/org/repo/issues/*", "when": {"body.state": "absent"}}]`. Rules narrow the
token and never widen it; a `deny` wins; `DELETE` is denied by every preset. `policy` **replaces**
the preset, rules and GraphQL setting (GraphQL is off unless `--allow-graphql`, so omitting the flag
turns it off), and needs no new
credential. A minted token's provider-side scopes follow a changed preset only from the next
`rotate`; until then the broker's rules are what apply. A minted Forgejo token holds only
repository and issue scopes, the only ones Forgejo accepts on a token limited to specific
repositories. Before delivering a rotated token, the hub checks that it reads its first repository
and that the account's token listing holds a token ending in the same eight characters.

**Status.** `list` prints each grant's state, mode, account, isolation, provider, instance, preset
and repositories, and never a token. States run `authorised → provisioned → delivered → verified`,
plus `failed`, `revoking` and `revoked`. `verified` means the broker made a real read call as the
expected account **and** a node that reports bypass evidence showed the broker carries the
station's traffic. How `verify` reads that evidence:

- A client that **bypassed** the broker fails the grant (`failed`, reason `bypassed: <clients>`),
  even one that was `verified` before.
- **No path routed** through the broker (`not-wired: <paths>`) is inconclusive: the state is kept,
  so a first verify stays `delivered`; the reason is written only if it would not replace another
  lifecycle reason.
- The identity matched but the node could not show the traffic is brokered: the grant stays (or
  goes back to) `delivered` with `coverage-incomplete: <bypassed|failed|refused-ca|unwired|probe-failed>`.
- Brokered, but not every client was measured: `verified` with the note
  `coverage: partial (untested: <clients>)`. The harnesses' own clients have no safe probe today,
  so they report `untested` and **most grants verify with partial coverage**: the generic clients
  were seen going through the broker, the harness's own client was not checked.
- A node too old to send bypass evidence verifies as before (identity only).

A verify can take up to 90 seconds, because the node probes its clients first. Isolation is `separate-user` (the broker runs as its own OS user) or `same-user`
(degraded, see below).

**Rotation and revocation.** `rotate` (minted) mints a new token, delivers and verifies it, then
revokes the old one; if verification fails the old token stays live. For a supplied or app grant,
rotate by sending a new credential with `secret`. `revoke` first wipes the station's copy (best
effort; queued if the node is offline, which cuts the station's access at once), then revokes a
minted token at the forge, retrying until it succeeds. Reassigning, unassigning or deleting a
station (or removing its node) marks its grants `revoking` in the same change and never waits on
the forge; the reconcile sweep (every 5 minutes, and when a node reconnects) finishes the job. A
new occupant starts with nothing.

**Verifying a grant.** After `grant`, `list` should reach `verified`; run `verify` after any node
change. Implementation: `apps/hub/src/routes/station-forge-api.ts` (routes, including
`GET …/forge-api/key`, which returns only the station's handover public key for the CLI to seal
to), `apps/hub/src/services/forge-api/station-forge-api.ts` (lifecycle), and
`apps/node-agent/cmd/agentpod-fleet/forge_api.go` (the CLI).

**Needs a node that supports it.** A station's node must advertise the `forge.api` capability;
an older node answers `capability-missing` rather than doing nothing.

**One broker per station, and what "isolated" means here.** A node that hosts several stations runs
several `stk` instances, one per station, each with its own OS user (`stk-<station>-<hash>`), state
directory (`/var/lib/<name>`), policy file (`/etc/<name>/supertoolkit.yaml`), runtime directory
(`/run/<name>`), proxy port, proxy key and systemd unit, so two stations can hold grants for the
same forge host and one station's credential is never in another's store. The node creates the
instance itself, the first time the hub asks for the station's key (`status`) or delivers a grant,
and only when it runs as root on Linux with systemd; on a node that cannot, deliver and status
fail with `station-instance-unavailable` (run `sudo agentpod-node forge-api setup --station
<stationId>` instead), and the node does not advertise `forge.api` at all, so the hub says
`capability-missing`. The node never falls back to a shared broker.

**An agent only counts as isolated if it runs as a user of its own, and today the node cannot make
that so.** The node starts ACP sessions and terminals with a plain exec and no uid switch: the
agents it spawns run as **the node's own user, root on any node that has instances**. A broker
protects nothing from an agent that is root or that shares a uid with another station: such an agent
can read other processes' environment and the harness files (where the loopback proxy key lives),
and the broker's control socket admits agents by uid. So the node judges isolation on where each
agent path of a station REALLY runs, and does not take `forgeApi.stationUids` (a declaration) as
proof: a station is `separate-user` only if the stk instance is separate-user AND every path its
harness has (`spawn` always; a long-lived `gateway` unit for Hermes) runs as a distinct non-node uid.
Spawned sessions run as the node and an unknown path counts as the node's uid, so **today every
station is reported `same-user`**, with `isolationDetail` `node-uid` (a lone station) or
`shared-uid` (two stations at the same uid), and a reason that names every cause (agents run as
root; stations share an agent uid). Nothing here spawns an agent as another user. Consequences:

- A second station is **refused** (`station-uid-shared`, on deliver and on the status call that
  fetches the key); the first station on a node is never refused. `forgeApi.stationUids` does not
  lift the refusal for spawn-path stations (it still sets who may use the broker's control socket
  and who owns a systemd-started harness's environment file).
- To run several stations on one node anyway, acknowledge the weaker isolation with
  `forgeApi.allowSharedAgentUid` (or `AGENTPOD_ALLOW_SHARED_AGENT_UID=1`, or
  `--allow-shared-agent-uid` on `forge-api setup --station`). The stations are then served, every
  reply reports isolation `same-user` with `isolationDetail: "shared-uid"`, and the node logs a
  warning once per instance. Treat those stations as able to act as each other.
- Station-by-station separation of agents (each one under its own user) is a different job from
  this one; until it exists, per-station brokers keep **credentials** apart, not **agents**.

| Setting | Node config (`forgeApi`) | Environment | Default |
|---|---|---|---|
| Proxy port range | `proxyPortMin`, `proxyPortMax` | `AGENTPOD_STK_PORTS=MIN-MAX` | `8900-8999` |
| Shared base policy | `sharedPolicy` | `AGENTPOD_STK_SHARED_POLICY` | `/etc/agentpod/stk-shared.yaml` |
| Instance registry (0600) | `registry` | `AGENTPOD_STK_REGISTRY` | `/var/lib/agentpod/forge-api/stk-instances.json` |

**Removing a station's instance is manual.** Nothing removes an instance for you: a station that
leaves the node keeps its user, unit, state, credentials and proxy port until you run
`sudo agentpod-node forge-api prune --station <stationId> --dry-run` (says what would go) and then
`... prune --station <stationId> --yes`. It removes that one station's whole instance (stops and
removes the unit, deletes the user, state and policy, removes the harness files) and frees its port,
and it only ever touches instances in the registry. Without a way for the node to learn which
stations the hub still owns, an automatic removal could delete live credentials, so none exists. The
node also refuses a deliver for a station key it does not itself detect (`station-not-hosted`) and a
status for a station whose recorded key it no longer detects, without creating anything; a station
can only be bound to one key (`station-key-changed`), and a first status for a station the node has
never seen cannot be checked (the frame carries no key).

The registry remembers which name and port belong to which station, so a restart reuses them. When
the port range is used up the next station is refused with `port-range-exhausted` (widen the range
or remove stations that are gone). The registry is read and written under a file lock (`<registry>.lock`), so the daemon and `forge-api
setup --station` in another process never lose each other's records. Do not edit the registry by hand; if the node reports
`registry-invalid` it has stopped touching instances until the file is fixed or removed.

**How a station's harness reaches its broker.** A station that holds a forge grant has its
harness started with that station's own instance's proxy URL (the proxy key is in it), the CA
variables (`SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS`,
`NODE_USE_ENV_PROXY`) and a placeholder (`stk:ref:<service>:v1`) in each grant's variable, never a
token. ACP sessions and terminals the node spawns get this at spawn time; a station with no
grant of its own is started exactly as before. A harness a systemd *user* unit starts
(`hermes-gateway-<profile>.service`) gets a node-owned environment file
(`/var/lib/agentpod/forge-api/harness-env/<instance>/<unit>.env`, mode 0600, owned by the
station's agent uid) and a unit drop-in (`~/.config/systemd/user/<unit>.d/90-agentpod-forge.conf`)
that reads it. The root `hermes` gateway and OpenClaw's single gateway serve several stations, so
they get nothing from this: one station's proxy cannot be given to a process other stations use.
The node refuses to write the file for a station whose agent uid is the node's own
(`harness-uid-is-node`) unless `allowSharedAgentUid` is set, because a file the node and every
other default-mapped station can read isolates nothing. **A running process keeps the environment
it started with**, so when a deliver or revoke changes the environment under a running unit the
ack says `needsRestart: true`; the node does not restart it (it cannot know the agent is not
mid-turn). **The hub ignores `needsRestart` today**, so nothing tells the operator: after a grant
or a revoke on a station whose harness unit is running, restart the station from lifecycle
yourself, or the old environment stays in force. The node never sets or changes `NO_PROXY` /
`no_proxy`; if one already covers a forge host (or is `*`) the harness bypasses the broker, and
the node logs a warning once. A proxy variable the harness environment or unit already sets
(`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, either case) blocks the broker for that harness: it is
started unchanged, never half-wired, and the node logs the variable's name (never its value). A
station key belongs to one station (`station-key-in-use`), and one unit serves one station
(`harness-unit-in-use`). The node never follows a symlink in the agent-owned wiring directory.
The ack's `wired` lists the units that carry the station's file. The proxy credential is only in
the harness environment and that file: never in a log, an ack or an error.

**Shared base policy.** An optional stk policy file (same format as `supertoolkit.yaml`, only its
`services:` are read) listing services every station needs. The node copies each entry into every
station's own policy when the instance is created and on every policy write, and marks the copies
(label `grant: shared:<service>`); edit the shared file and the next write for a station refreshes
its copy, delete an entry and the copy goes. A shared entry never replaces or removes a station's
own entry: if its service name, host or environment variable is already taken in a station's policy
it is skipped for that station (the node logs it). A grant for a host a shared entry already brokers
is refused with `policy-conflict`. A shared file that cannot be read stops grants and policy
changes with `shared-policy-invalid`, but never a revoke. **Credentials for shared services are not
delivered by the hub or the node**: the node copies the entries only, and loading a shared service's
credential into each instance is yours to do. When you remove a service from the shared file, its
copy leaves every station's policy and its credential is forgotten (`stk revoke`) first; the node
checks the file at start and before each deliver, policy and status.

### 12a. Limits

- **No protection against root.** An agent or user with root on the station can read the broker's
  store.
- **Same-user mode is weak, and today it is every station; write grants need your acknowledgement.**
  When the broker runs as the agent's own user, only file permissions separate them, and the agent
  can read the broker's store. Agents spawned by the node run as the node's uid, so every station
  currently reports isolation `same-user` (`isolationDetail` `node-uid`, or `shared-uid` when
  acknowledged on the node). A **write grant** is any preset except `read` (`issues`,
  `pull-requests`, `maintain` and `none` all count), or `read` with an `allow` rule for a method
  other than GET, HEAD or OPTIONS. The hub refuses a write grant (409
  `same-user-acknowledgement-required`) unless the operator passes `--acknowledge-same-user`
  (`acknowledgeSameUser: true`), on `grant` and on a `policy` that moves a grant to write. It
  assumes same-user unless the node has shown `separate-user` for the station's grants, so a
  supplied or app write grant always needs it today. If a node's delivery reports `same-user`
  for an unacknowledged write grant anyway, the grant is not delivered: the node's copy is wiped,
  a minted token is revoked, and the grant is `failed` with that reason. The acknowledgement is an
  operator decision: the hub records who gave it and when (from the signed-in account, never the
  request body), the audit row records the request, `list` shows only that it was given, and a
  rotation keeps it. Read-only grants never need it. Agents must never pass the flag.
- **A node preparing its broker answers later, not never.** The first grant on a station can make
  the node install its broker instance; the hub waits up to 120 s for that (`forge.api.status`,
  `forge.api.deliver`). If an install is already running the grant answers 503 `station-preparing`
  with `Retry-After`, and nothing is created; a delivery that meets it is retried with the same
  sealed blob. A node that refuses the station answers 409 with its code: `station-not-hosted`,
  `station-key-changed`, `station-uid-shared` or `stk-unavailable`.
- **The hub sees a minted token for an instant**, between minting and sealing it. It stores only the
  sealed envelope.
- **Every forge-api route needs the hub's Forgejo admin configuration.** Without `FORGE_URL` and
  `FORGE_ADMIN_TOKEN` on the hub, every `forge-api` route answers 503, even for a GitHub-only
  (`app` or `supplied`) grant, and the reconcile sweep does not run.
  The forge fence and per-agent node-broker tokens need more settings beside these: see 12b.
- **agentpod cannot revoke a supplied token at its provider.** `revoke` removes it from the station;
  revoke it at the provider yourself, then run `fleet stations forge-api confirm-revoked`.
- **A client that ignores proxy settings bypasses the broker.** It sends a placeholder and gets a
  plausible 401; detection is by test, per harness, not by prevention. `verify` runs stk's probe
  through the station's own instance (curl, python3, node and a Go client against a local stand-in
  at a host that cannot resolve) and reports each as `honoured`, `bypassed`, `refused-ca`,
  `untested` or `failed` in the ack's `bypass.clients`. A `bypassed` client makes the verify
  `ok: false` with a reason starting `bypassed:`. The station's own harness client is `untested`
  unless a safe probe command is configured (none ships), and is never reported `honoured`
  without one. `bypass.paths` says which harness paths the node routed through the broker
  (`spawn`, and `gateway` for hermes/openclaw) and `bypass.wiringBlocked` why a path is not.
  `bypass.brokered` is wiring AND measurement: true only when every path is wired, the probe ran,
  and no client is `bypassed`, `failed` or `refused-ca`. `bypass.measured` is `complete` only when
  every client row (including the harness's own) is `honoured`, else `partial`; an untested client
  is never evidence. The probe takes up to 45 s, is skipped when stk's own verify already failed,
  and a clean result is reused for 60 s per station (never a failure; any deliver, policy, revoke
  or wiring change drops it). Harness probes are refused on a root node. A station with no wired path at all is
  `ok: false` with `not-wired:`. The hub reads all of this as described under **Status**:
  `bypassed` fails the grant (a verified one too), `not-wired` is inconclusive (state kept),
  `brokered: false` keeps or puts the grant at `delivered` with a `coverage-incomplete` note, and
  `brokered: true` with `measured: partial` verifies with a `coverage: partial` note. A rotation
  still finishes on a station that cannot show brokered traffic: once the node acknowledged the
  new token and its identity matched, the old token is revoked; the grant stays `delivered` with
  the coverage note. The reconcile sweep does not re-verify a not-brokered grant within 30 minutes;
  `fleet stations forge-api verify` always runs.
- **Body-level rules cover JSON REST only.** A rule that would have to read a GraphQL or non-JSON
  body cannot be enforced.
- **Forgejo's token listing and repository confinement are to be verified live** against the real
  forge before relying on them for orphan cleanup and repository restriction.


### 12b. The forge fence and per-agent node-broker tokens

Beside `FORGE_URL` and `FORGE_ADMIN_TOKEN`, five hub settings turn on the forge sync, its automatic
apply and the per-agent tokens. Both read the organization plane's access grants.

| Setting | What it does |
|---|---|
| `FORGE_SYNC_ORG` | The forge organization whose repositories the grants expand over and whose teams the sync plans. Needed by both features. |
| `FORGE_SYNC_SHARED_IDENTITY` | The shared forge account (the suite's bot) the sync puts in `agents`, in `agents-read` and in `agents-closed`, each while that team has repositories. |
| `FORGE_SYNC_PROTECTED` | Comma-separated forge accounts the sync never adds, removes or deletes (the operator, `renovate-bot`, other humans and bots). One found inside a derived team is a conflict, and apply is refused until it is moved by hand. |
| `FORGE_SYNC_AUTO` | Exactly `1`: each reconcile sweep applies the derived teams' plan without a `--confirm`, unless it holds a legacy-team action, a conflict, or a repository with Actions secrets newly added to `agents` (below). Anything else, or unset (the default), turns it off. |
| `FORGE_PRINCIPAL_GRANTS` | Exactly `1`: each reconcile sweep also keeps one minted token per agent on its node's registered broker. Anything else turns it off. |

The sync (`GET /api/forge/sync`, `fleet forge sync`) answers 503 `forge-sync-not-configured` until
`FORGE_SYNC_ORG`, `FORGE_SYNC_SHARED_IDENTITY` and at least one `FORGE_SYNC_PROTECTED` account are
set. A check changes nothing. To apply, `fleet forge sync --apply --confirm <hash>` sends
`POST /api/forge/sync` with `{"confirm": "<hash>"}`, which applies exactly the plan that hash names
(409 `plan-changed` if the forge or the grants moved since, 409 `conflicts` while a protected account
sits in a derived team), audited change by change. Both the check and the apply answer 503
`forge-sync-truncated` when the plane lists 500 agents or more, the most its list returns: the list
may be truncated, and planning from it would remove the agents left out. Each legacy team (outside `Owners`, `agents`,
`agents-read` and `agents-closed`) holding agents is listed with its permission and repositories:
agents are removed from it, or a team of agents only is deleted. A team with no agent in it is left alone.

**Applying the derived teams automatically.** With `FORGE_SYNC_AUTO=1` and the three `FORGE_SYNC_*`
settings, every reconcile sweep (every 5 minutes; not a node's reconnect) first plans the sync as
`fleet forge sync` does and applies the plan by itself when every change in it is to `agents`,
`agents-read` or `agents-closed`, or a `card/**` or `superbench/checkpoints/**` protection on a
repository in `agents`. So an access grant approved in the organization plane reaches the forge fence
within one sweep, and an expired grant's repository leaves it, before the same sweep mints the
agents' per-agent tokens. Each change is audited like the operator's apply, as
`system:forge-sync-auto`, in the hub's home workspace.

What it never applies, leaving the whole plan for `fleet forge sync --apply --confirm <hash>`:

- a plan with any legacy-team action (an agent to take out of a team outside the derived ones, or a
  team of agents to delete);
- a plan with a conflict (a protected account inside a derived team);
- a plan that adds to `agents` a repository with Actions secrets: agents' pull request workflows
  could read them. `fleet forge sync` lists those repositories and their secret names before you
  confirm; the automatic sync logs them once per plan instead. A repository already in `agents`
  does not hold a plan (its secrets were already readable);
- anything when the forge or the organization plane cannot be read, when the plane lists no agents
  while `agents` or `agents-read` has members, when the plane's list of agents reaches its read limit
  (500: the list may be truncated, and an agent left out would be removed), or while the hub's home workspace is not yet known
  (nothing could be audited).

A plan held back is logged once per plan hash. Principals with forge grants but no forge account get
nothing from the sync; an applied plan logs them. A forge refusal stops the run at that change, audited
as an error, and the next sweep tries again. Before turning it on, run `fleet forge sync` once and
check it shows no legacy actions, no conflicts and no repository whose secrets it would newly expose.

**Closed repositories stay visible to the shared identity.** A repository with the topic
`agents-closed` is left out of `agents-read` (an `owner/*` grant never reaches it), but SuperToolkit's
broker builds its list of closed repositories from what the shared credential can see, and an
`access:` request is refused only for a repository on that list. So the sync keeps a third derived
team, `agents-closed` (read, not all repositories), whose repositories are exactly the organization's
closed ones and whose only member is the shared identity. Without it a private closed repository
would drop off the broker's list after a sync, and an `owner/*` grant would be forwarded instead of
refused. No agent is ever a member: one found there is removed, and a protected account found there
is a conflict, as in the other derived teams. With no closed repository the team is not created, and
an existing one is emptied.

**Card branches are protected on agent repositories.** Several agents push to one card branch, and
the broker that forwards a push cannot tell a force-push from an ordinary one, so the forge itself
must refuse it. The sync keeps a branch protection rule named exactly `card/**` on every repository
in `agents` (each repository some agent may propose on): push stays open to everyone with write, and
the forge refuses a force-push or a deletion of any `card/...` branch. A repository lacking the rule
is listed in the plan (`protect card/** on <repo>` in `fleet forge sync`) and the rule is created
first when the plan is applied, before any team change, audited like the rest. The sync never edits
or removes a protection: a rule with another name (even `card/*`) is left alone and does not count,
and repositories outside `agents`, closed ones included, are not touched. Removing a repository from
`agents` leaves its rule in place.

SuperBench's checkpoint branches (`superbench/checkpoints/<bench id>`) get the same: every repository
in `agents` also carries a rule named exactly `superbench/checkpoints/**`, with the same body (push
open to everyone with write, so no force-push and no deletion). Each missing rule is its own plan
line (`protect superbench/checkpoints/** on <repo>`); a repository that has both rules plans none.

**Per-agent tokens.** With `FORGE_PRINCIPAL_GRANTS=1`, the forge admin settings and `FORGE_SYNC_ORG`,
each sweep (every 5 minutes, and when a node reconnects) mints a token for each agent seated on a node
whose broker is registered (`apn forge-api node-broker register`), scoped to the repositories its
grants reach, seals it to that broker's key and delivers it into the agent's own slot. A changed scope
rotates the token only once the node's broker answers: a narrowed scope waits for the node, and the
wider token stays live until the rotation finishes (a narrowing rotation that fails revokes the grant
and the old token with it). Access that is gone entirely (the agent's grants, its seat or its forge
account changed) is revoked whether the node answers or not. An agent that occupies a remote bench
stage is also seated on that stage's bench node: SuperBench pushes the stage's cards as that agent
through the bench host's broker, so the bench node's registered broker gets its own grant for the
agent (same repositories and preset, its own token), while the stage's station is still occupied by
the principal and at the occupancy epoch its profile pins. Removing the stage, making it one-shot, or
re-staffing its station revokes only the bench node's grant; after a re-staff the new occupant is
seated there once the stage is refreshed (`fleet bench stage set NAME --refresh`). A stage still
served from the legacy profile file seats no one on its bench node until it is adopted into the
hub's table (any `fleet bench stage set` on it). **Unsetting `FORGE_PRINCIPAL_GRANTS` or
`FORGE_SYNC_ORG` revokes every node-broker token** at the next sweep; it does not leave them in place.

The node's registration file is trusted only when root owns it and neither group nor others can write
it (0644 or 0640), or when the node's own user owns it with mode 0600. On a node that runs as the
agents' uid, keep it root-owned, or an agent could point the node at a broker of its choosing. The
registered command should be a fixed wrapper (for example
`sudo -n -u stk /usr/local/sbin/stk-node-broker`) that pins `STK_HOME`, `STK_CONFIG`,
`STK_PASSPHRASE_FILE` and the stk binary, and the node's sudo rule should allow only that wrapper.
A node-broker verify is `ok` once the slot is accepted and stk doctor's access line is healthy (other
doctor checks do not decide it); it names no login, since the token was minted for that account by name.

## MCP request limits

HTTP MCP requests are limited to 1 MiB. Tool arguments may contain at most
10,000 array elements and object keys in total, including unknown fields. An
oversized body returns HTTP 413; excessive argument structure returns a tool
error before the tool runs. Send references or smaller batches for larger work.
