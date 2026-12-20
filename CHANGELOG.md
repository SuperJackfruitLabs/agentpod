# Changelog

All notable changes to AgentPod are documented in this file.

Format: [Keep a Changelog](https://keepachangelog.com/en/1.0.0/). Versioning: [Semantic Versioning](https://semver.org/).
Entries go under `## Unreleased`; a release-prep PR stamps them `## vX.Y.Z — YYYY-MM-DD`
(`sh .github/release/prep-release.sh vX.Y.Z`), and the release notes quote that section.

---

## Unreleased

## v0.1.147 — 2026-12-20

### Fixed

- Per-agent forge token rotation works again. 0.1.146 added `read:user` to every preset, but Forgejo
  accepts only repository and issue scopes on a token limited to specific repositories, so it refused
  every per-agent mint (HTTP 400). The presets are back to repository and issue scopes only, and the
  hub's check of a rotated token no longer calls `GET /api/v1/user`: the new token must read the
  first repository it was minted for, and the account's token listing must hold a token with the
  same last eight characters.

## v0.1.146 — 2026-12-20

### Fixed

- A forge token rotation no longer fails its own check. Minted Forgejo tokens now carry `read:user`
  in every preset, so the hub's check of the new token (`GET /api/v1/user`) and the broker's identity
  read stop answering 403. Before, every rotation was undone before delivery, so an agent's
  per-agent token never picked up a repository added by a later access grant. Existing tokens gain
  the scope at their next rotation.

## v0.1.145 — 2026-12-18

### Added

- The hub can apply the forge's derived teams by itself. With `FORGE_SYNC_AUTO=1` (off by default),
  every reconcile sweep applies the forge sync plan without `--confirm` when its changes are all to
  `agents`, `agents-read` or `agents-closed` (and their `card/**` and `superbench/checkpoints/**`
  protections), before the per-agent token pass, so an approved or expired access grant reaches the
  forge within one sweep. A plan with a legacy-team action, a conflict, or a repository with Actions
  secrets newly added to `agents` (readable by agents' pull requests) is never applied this way:
  it waits for `fleet forge sync --apply --confirm`, which behaves as before. Changes are audited as
  `system:forge-sync-auto` (`docs/OPERATING.md` §12b).
- `GET` and `POST /api/forge/sync` (and the automatic sync) refuse with 503 `forge-sync-truncated` when
  the organization plane lists 500 agents or more, the most its list returns: planning from a
  truncated list would remove the agents it left out.
- The node tells SuperBench which agent a bench and its lease are for. A bench stage's registry
  profile may name its agent principal (`principal_id`, a `prn_`), and the node advertises
  `bench.registry.principal` so the hub knows it may write one. When benchd's remote status lists
  `agent_principal`, the node sends the profile's principal as `agent_principal` on the card's
  create and on every lease and run, and on a checks-only copy's recover and lease. Without the
  feature, or without a principal, every request is byte for byte what it was. The hub writes the
  station's occupant as the profile's `principal_id` on `fleet bench stage add` and `set` (only to a
  node that advertises `bench.registry.principal`), a `--repin` writes it for every other stage the
  node serves that lacks it, and `fleet bench doctor` lists `principal` among a stage's stale pins
  when the served profile names another agent than the station's occupant (fix: `--refresh`).
- An agent's forge token also goes to the bench host that serves its stage. With
  `FORGE_PRINCIPAL_GRANTS=1`, an agent occupying a remote bench stage is seated on the stage's bench
  node as well as on its station's node: the bench node's registered broker gets its own grant (same
  repositories and preset, its own token) while the stage's station still has that occupant at the
  profile's occupancy epoch. Removing the stage or re-staffing its station revokes only that grant
  (`docs/OPERATING.md` §12b).
- The forge sync keeps card branches protected on agent repositories. Every repository in the
  `agents` team (one some agent may propose on) gets a branch protection rule named `card/**`, so the
  forge refuses a force-push or a deletion of a shared card branch, which the broker forwarding a push
  cannot tell apart. Push stays open to everyone with write. The plan lists each repository lacking
  the rule, its hash covers them, `fleet forge sync` prints `protect card/** on <repo>`, and apply
  creates the rules first, audited one by one. The sync never edits or removes a protection, and
  leaves repositories outside `agents` alone (`docs/OPERATING.md` §12b).
- The forge sync keeps SuperBench's checkpoint branches protected too. Every repository in `agents`
  also gets a rule named exactly `superbench/checkpoints/**`, with the same body (push open to
  everyone with write, so no force-push and no deletion of a checkpoint branch). Each missing rule is
  its own plan line (`protect superbench/checkpoints/** on <repo>`), created first on apply like the
  card rule; a repository with both rules plans none.

### Fixed

- A Salaam session no longer ends when two renewals of its lease overlap. Its authority tick and a
  node reconnect (or a turn's own renewal) could renew at once; each claimed a lease sequence, the
  later claim voided the earlier one's receipt, and the session ended on "Salaam authority changed
  while renewal was in flight". The hub now renews each session one renewal at a time, the second
  starting from the first's saved lease; a revocation or stop between them still fails it.
- The node's MCP proxy no longer truncates a reply from an upstream that answers before reading the
  request. Writing the reply's headers made the proxy's server discard the rest of the request body
  while it was still being forwarded; the short body failed the upstream write, the connection was
  closed mid-reply, and the harness got a cut-off response. The proxy now forwards full duplex.

## v0.1.144 — 2026-12-15

### Fixed

- The forge sync keeps closed repositories visible to the shared identity. A third derived team,
  `agents-closed` (read, not all repositories), holds exactly the organization's repositories with the
  `agents-closed` topic, and its only member is the shared identity: SuperToolkit's broker builds its
  closed list from what that credential can see, so after a sync a private closed repository had
  dropped off the list and an `owner/*` grant was forwarded (the forge answered 404) instead of
  refused. No agent is ever a member (one found there is removed; a protected account there is a
  conflict). With no closed repository the team is not created, and an existing one is emptied. The
  plan, its hash and `fleet forge sync` show it like the other derived teams (`docs/OPERATING.md` §12b).

## v0.1.143 — 2026-12-15

### Added

- The forge's coarse fence is planned from the organization plane's access grants: `GET /api/forge/sync`
  returns the plan and its hash and changes nothing; `POST /api/forge/sync` with `{"confirm": "<hash>"}`
  applies exactly that plan (409 `plan-changed` if the forge or the grants moved since, 409 `conflicts`
  while a protected account sits in a derived team), audited change by change. Two derived teams carry
  it: `agents` (write on every repository some agent may propose on) and `agents-read` (read on every
  repository some agent may read), each with the shared identity while it has repositories. Agents are
  taken out of every other team, and a team of agents only is deleted; the plan shows each such team's
  permission and repositories, so what goes is visible before it goes. `Owners`, protected accounts and
  teams with no agent in them are never touched. `fleet forge sync` prints the plan, and
  `fleet forge sync --apply --confirm <hash>` applies it. Workspace admin only; configured by
  `FORGE_SYNC_ORG`, `FORGE_SYNC_SHARED_IDENTITY` and `FORGE_SYNC_PROTECTED` (`docs/OPERATING.md` §12b).
- Per-agent forge tokens on a node's own broker. With `FORGE_PRINCIPAL_GRANTS=1` (and `FORGE_SYNC_ORG`
  and the forge admin settings), each reconcile sweep keeps one minted token per agent seated on a node
  whose broker is registered, scoped to the repositories that agent's grants reach (`pull-requests` for a
  proposer, `read` otherwise), sealed to the node broker's key and delivered into that agent's own slot.
  A changed scope rotates the token once the node's broker answers (until then a narrowed scope leaves the
  wider token in place); an agent whose access is gone, whose forge account changed, or whose node unregistered its broker is revoked. Unsetting the flag
  or `FORGE_SYNC_ORG` revokes every node-broker token. Migration 0147 adds `target` and `node_id` to
  `station_forge_api_grants` (existing rows stay station grants).
- `apn forge-api node-broker register|show|unregister` records the node's single stk broker: its service
  name and the command prefix that reaches its stk (a fixed wrapper run through `sudo`, for example
  `sudo -n -u stk /usr/local/sbin/stk-node-broker`). The registration file is trusted only when root owns
  it and nobody else can write it (0644 or 0640), or when it is the node user's own and private (0600).
- A node-broker verify reports the slot accepted and the broker's access loaded (`stk doctor`'s access
  line, whatever doctor's other checks say), and names no login: it makes no read as the agent. The hub
  accepts it as verified without a login, since the token was minted for that account by name; a login
  the node does name must still match.

### Fixed

- A Salaam run's deliverables are linked to the card at the SuperLibrary version the run
  published (`/a/<item>/v/<n>`), not the item's floating address, so the web gate and the
  board-room message show what the run handed off rather than whatever the item holds later.
- A board whose chat moved to SuperExchange (`BOARD_CHAT_MOVED_BOARDS`) no longer leaves the
  gates, delivery follow-ups and waiting cards the hub had posted in its old room looking live.
  The gate sweep closes each one once, with the `settled_elsewhere` outcome and a line saying it
  is answered in the board's new room now.

### Changed

- Treaty pins move to 0.0.30 (`treaty-contracts`, `-cloudevents`, `-ecosystem-identity`, `-matrix-events`;
  `treaty.json` stops consuming `superbench.consumer-bindings`, which that release's registry drops). The hub's
  organization-plane client can read the workspace's access grants (`GET /api/access/grants`, 200 principals a
  request, every answer held to treaty's contract); the forge sync and the per-agent node-broker tokens below read it.

## v0.1.142 — 2026-12-10

### Fixed

- A remote bench stage's attempt on the card shows what the agent did on the bench: its tool
  calls and their results, thoughts, replies and errors, as an ordinary stage's attempt does,
  between the checkpoint's own steps. The hub projected the remote turn's ACP events only to
  build the handoff's summary and posted none of them, so the attempt showed only
  `checkpoint.*` steps. They are now posted in order on the attempt's own run, and the turn's
  end waits (at most 30 seconds) until they reach the board, so the steps the checkpoint posts
  after it follow them. A post the board refuses is logged and never ends the turn.
- Commits a Hermes agent makes on a remote bench carry that agent's name, not the first agent's
  to commit on the card's bench. The node puts the station's agent in Hermes's environment as
  `GIT_AUTHOR_*` and `GIT_COMMITTER_*`, but Hermes's SSH backend forwards only its passthrough
  names, so the bench never saw them; the first agent to commit wrote its identity into the
  checkout's config, and the bench is kept from stage to stage. The `agentpod-live` plugin
  (0.3.2, shipped in `apn`) now adds whichever of the four names the process holds to that
  passthrough list while the profile is attached, so git on the bench prefers them. A station
  picks it up after its node is updated and `apn hermes-live enable --profile <name> --apply`
  is re-run for each profile, then the gateway restarted.

## v0.1.141 — 2026-12-10

### Fixed

- An agent whose station serves a remote bench stage claims ordinary stages again. Each cycle
  asks the board for bench work first (a checkpoint-only claim); when none was ready, the cycle
  ended there and never made the ordinary claim, so every ordinary stage stayed unclaimed while
  the board's eligibility read showed the agent eligible. The cycle now goes on to the ordinary
  claim, as it already did when the checkpoint path was refused or held.

## v0.1.140 — 2026-12-09

### Fixed

- A remote bench session of a Hermes profile with a name longer than about 11 characters no
  longer fails every terminal and file call with `SSH connection failed: unix_listener: path …
  too long for Unix domain socket`. Hermes put its SSH control socket under the profile's
  scratch directory, and the path passed Linux's 107-character limit. When the path would not
  fit (keeping 4 characters spare), the node now launches that session with `TMPDIR`, `TMP` and
  `TEMP` pointed at a short directory of its own, `~/.ap-tmp/<12 hex>` under the node user's home
  (mode 0700), removed when the session ends; a node sweeps any its last run left when it starts.
  Other sessions are launched unchanged. `fleet bench doctor --execution remote` and
  `bench.remote.preflight` report the length as `station: SSH control socket path`: PASS, PASS
  with "short temp dir will be used", or FAIL when the node user's home is too long for even that.
- A bridge agent no longer stops claiming for good after one 401 or 403 from SuperPipeline. The
  loop halted on the first refusal, and the supervisor kept the halted loop registered as running,
  so no tick restarted it and a disable and re-enable inside one reconcile tick changed nothing it
  could see: a card that reached the agent's stage later was never claimed. A refusal now backs off
  (doubling, to fifteen minutes) and the next cycle exchanges the credential again; it is logged
  once per interval with a count, and after three in a row at error level ("needs attention") and
  as `loop.state: "credential-refused"` on the row in `GET /api/admin/bridge/agents` (`fleet bridge
  list`). Every loop exit (a foreign run, an unexpected error) is logged with the agent and reason
  and restarted after a backoff unless the row was disabled or removed; a row edit rebuilds an
  ended loop at once. A watchdog restarts a loop that has not started a cycle in thirty minutes
  while between cycles, and reports (never stops) a cycle in flight for over an hour. A stop that
  lands during a cycle no longer waits out the next idle poll.
- A bench stage whose repository has no base set (a `--repo` without `base=`) no
  longer leaves every card's first attempt at `prepare_pending` forever. The node built a request
  with an empty base, its own intent journal refused it, and it answered `pending` with no log
  line and never asked SuperBench to create the bench; each hub re-send did the same. An empty
  base is now valid (the create sends none and SuperBench uses its default). A prepare the node
  cannot build a valid request for is refused `unsupported` with the reason, so the attempt fails
  named instead of waiting, and the node logs every prepare it leaves pending, with its attempt.
- `fleet bench doctor --execution remote` and `bench.remote.preflight` no longer fail
  `station: Hermes ACP and MCP extras` with "running /bin/sh: exit status 2" on a station whose
  `hermes` is a chain of sh launchers. The node asks the launcher for the runtime it really starts
  (`hermes --print-runtime-command`) and runs the import check under it, after Hermes's own
  bootstrap, from `/`, with only the node's `HOME`, `PATH`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`
  and `TMPDIR`, and bounded output. A launcher that is itself a Python script still runs the check
  under its shebang's interpreter. The interpreter printed must be an absolute path to an
  executable file, in the `[PYTHON, -I, -c, BOOTSTRAP]` shape Hermes prints.

## v0.1.139 — 2026-12-09

### Added

- `fleet bridge switch-check` lists every roster row that still claims with a token and whether a
  switch to station-plane sign-in would pass now, trial exchange included. It changes nothing.
- `fleet bridge restore-token KEY` and `fleet bench stage rm NAME --restore-token` undo a switch to
  station-plane sign-in with no new token, until the row's first claim on the new sign-in.
- `fleet bench stage add|set --allow-unchanged` prints the stage's policy with `allowUnchanged:
  true`, so a stage whose work makes no commit settles (migration 0143).
- `fleet bench stage add|set --task-timeout D` sets how long one card's task may run, from `5m`
  to `60m` (30 minutes, as before, when not given). A remote stage's turn is bounded by it, dirty-tree
  retries and hub restarts included. It is stored per stage (migration 0144), shown in `stage list`
  and by `fleet bench doctor NAME` (`stage: task timeout`), and applies from the next card: a change
  does not replace the stage's profile, so an attempt already running keeps its own.
- A remote bench stage whose agent leaves uncommitted or untracked files past its two retries no
  longer holds its bench for root on the bench host: where the bench host's node advertises
  `bench.remote.discard`, SuperBench's `discard` returns the workspace to its last confirmed
  checkpoint and keeps what it removed, the finish is sent again, and the settlement's `discarded`
  (or the failure's reason) names the discard id and the first paths in each repository. A node or
  SuperBench without discard keeps the old failure, the lease held for an operator; each discard
  refusal (no confirmed checkpoint, stray root entries, unmerged paths, too large, did not finish)
  fails the run with its own reason. The held-bench operator path now starts with
  `stop_admin` and `discard_admin`.
- `fleet bench stage add|set --checks-only`: a remote stage that only checks the work gets its own
  copy of the card's bench, recovered with SuperBench `recover` from the writer's last confirmed
  checkpoint on the same bench host, and settles that checkpoint unchanged with the outcome the
  agent recorded (pass, or changes-needed with its findings). A commit in the copy fails the run
  (`remote.committed`); the copy is released and reclaimed when the turn ends, and one SuperBench
  will not release is reported held with its key (`remote.copy_held`, and on the card). Its branch,
  `card/<card>-check-<digest>` (inside the forge's `card/*` push limit), is named on the card and
  recorded on the attempt for removal: a bench host cannot delete it. A claim whose bench
  host does not hold the card's workspace is refused before anything is prepared. Stored per stage
  (migration 0146), read at the claim; the bench node must advertise `bench.remote.checks-only`.
- `fleet bench doctor NAME` compares the board's stored policy with the one the hub expects and
  names each difference (`stage: board policy`). It reads the board with the stage agent's own
  credential, which needs SuperPipeline's `read` scope; without it the line is a warning.
- `fleet bench doctor --station S --execution remote --bench-node N` checks a station for a remote
  stage before the stage exists: the placement `stage add` would refuse, the Hermes preflight on
  the station's node, and the registry and bench daemon on `N`.

### Changed

- `fleet bench stage add` checks the switch of the stage's roster row to station-plane sign-in
  before anything is written, and refuses with `ROSTER_SWITCH_REFUSED`, naming a missing `claim`
  or `run` scope, when the occupant's grant could not be spent. The row is switched only after the
  node serves the stage, and keeps its claim token, encrypted, until its first accepted claim
  (migration 0142).
- The policy `fleet bench stage add`, `set` and `doctor` print is one policy for every stage
  registered against the same board stage (same board and `--stage-id`): its `executors` names
  every agent and station, and `policyConflicts` names any other field the stages disagree on.
- `fleet bench doctor --station S` reports a token roster row as the row `stage add` will switch,
  with the switch's trial exchange, instead of failing `roster: credential source`.
- On a remote bench stage the agent records its handoff's named fields and its outcome with
  `superpipeline_complete` (SuperPipeline checks them against the stage's completion rule and
  settles nothing), and the hub carries them into the settlement: the fields in the finish report,
  `changes-needed` with its findings as the settlement's outcome, which sends the card to the
  stage's return stage. With nothing recorded the handoff is `{summary, station, session}` and the
  outcome `pass`, as before. The card prompt on a checkpoint stage tells the agent to do this.
- A remote bench stage's handoff names the card's branch, `branch: card/<card id>`, where its
  checkpoint pushed the card's commits in every repository, so a later non-remote stage can open
  the pull request (through the station's SuperToolkit forge service). The hub sets it: an
  agent-supplied `branch` is replaced. The remote turn's prompt says where the commits go.
- A bench stage's settlement the board refuses for good (`COMPLETION_REQUIRED`,
  `APPROVAL_SUBJECT_REQUIRED`, `INVALID_OUTCOME`, `INVALID_CHECKPOINT`, `INVALID_COMPLETION_STATE`, each
  at its own status) fails the run after one post, with the board's code and message on the card and
  as the run's failure reason. It used to be posted again on every pass, the run kept working on
  heartbeats and the reason was only in the hub's log. Timeouts, 5xx and conflicts a retry can fix
  are retried as before (migration 0145).

## v0.1.138 — 2026-12-01

### Added

- `fleet token --audience URL` prints a short-lived (300 s) Accounts access token for that
  audience, exchanged with the device credential `fleet login` stored. Only the token goes to
  stdout, and it refuses to write to a terminal, so it is for piping, for example
  `fleet token --audience https://HOST | bench workspace remote-credential … --id-token-file - KEY`.
- The console has an address for an agent session, `/sessions/<session id>`, and one for its
  transcript. The station's chat panel attaches to that session, and the address follows the panel
  when it moves to another session.

### Changed

- A harness permission's preview now shows every ACP tool-call attachment that can be shown word
  for word, links and embedded resources included. Before, any attachment other than text or a
  field marked the preview incomplete, and consumers withheld approval.
- Test fixtures, the e2e harness, comments and runbook examples use neutral host, agent and
  person names. Behaviour and configuration defaults are unchanged.

## v0.1.137 — 2026-11-30

### Upgrade notes

- **A remote bench stage needs the `agentpod-live` plugin 0.3.1.** Until a station's plugin is
  updated (`apn hermes-live enable --profile NAME --apply`, then restart the gateway), its attach
  refuses with `plugin_missing`. `fleet bench doctor` names the station.
- **Rolling a bench host's node back past this release needs its card benches finished first.**
  When the host's SuperBench takes labels, this node records a card's board and card in the
  attempt's journal as it first prepares the bench. An older node build cannot read such a
  journal entry. Before downgrading, let the cards on that node's benches finish (or reclaim their
  benches); a node with no labelled attempt in flight rolls back as before.

### Added

- `fleet bench watch CARD --public-key FILE` gives a workspace admin a read-only SSH certificate for
  the bench a card works in, relayed by the bench host's node (new admin routes
  `POST /api/admin/bench/watch` and `/unwatch`). It writes the certificate beside the key and a
  known_hosts line for the bench host, and prints the `ssh` command. The private key never leaves
  the caller's machine. `fleet bench unwatch CARD` ends the caller's grants. Both are audited
  (`bench_watch`, `bench_unwatch`, ids only). Needs a bench host's node that advertises
  `bench.watch` and a SuperBench with `remote_access` and `remote_watchers` on; the guide's
  "On the bench host" lists the rest.
- `fleet bench doctor` checks a remote stage's station Hermes on the station's own node (new node
  verb `bench.remote.preflight`): its terminal backend, credential files, the `agentpod-live`
  plugin, Hermes's ACP and MCP extras, and a model credential (named, never shown; a WARN line
  when none is found). The first production remote stage found every one of these missing while
  the doctor passed.

### Fixed

- **A bench host with remote history labels its card benches.** The node read every SuperBench
  remote reply under the 16 KiB a request may be. A host that had issued some certificates answers
  `remote_status` with more than that, so the node took the host for one without labels and made
  card benches unlabelled (no `fleet bench watch` for them), and a remote card that ran about 30
  commands could no longer find its execution. Replies are now bounded at 1 MiB, above the most
  `remote_status` (50 certificates, 50 sessions) and `grant_list` (200 grants) send.

- Edits through Hermes's file tools work on a bench that shares the station's host. Hermes's
  edit-approval preview read the bench's file from the gateway's own disk, where it is private to
  the payload user, and denied every `write_file` and V4A patch with permission denied. The
  plugin (0.3.1) treats such a file as absent there, as it is on any other host.

## v0.1.136 — 2026-11-29

### Upgrade notes

- **A node that runs as root (a system-wide Linux install) stops offering the terminal and file
  editing when it updates to this release.** They are now settings in the node's own config, off
  by default for a root node. To keep them, add this line's two keys to
  `/root/.config/agentpod-node/config.json` on the node and run `apn restart`:
  `"terminal": true, "fileWrites": true`. Nodes that run as an ordinary user, and macOS nodes, are
  unchanged. Reads, logs, health, lifecycle and chat are unchanged everywhere.

### Changed

- The node's owner decides whether the hub may open a shell on the host (`terminal`) and change
  files in a station's workspace (`fileWrites`): two keys in the node config that nothing the hub
  sends can change. Unset, they are off for a node running as root and on for any other. While
  one is off the node does not advertise the `terminal` or `fs.write` capability, and a request
  that reaches it is refused with `terminal_disabled` or `file_writes_disabled`.
- Changing the workspace's declared harness settings, and exempting a station or node from one,
  needs a workspace admin. A member can still read them.

### Fixed

- File writes, new folders, moves and deletes in a station's workspace stay inside it even when a
  folder is swapped for a link while the request is being handled.
- A remote bench stage's agent is no longer told to finish with `superpipeline_complete`, which
  the board refuses on a checkpoint stage (`CHECKPOINT_REQUIRED`). It is told to commit and end
  its turn, so the coordinator settles the stage; `superpipeline_block` still says it could not
  finish.

## v0.1.135 — 2026-11-27

### Upgrade notes

- Migration 0141 (`superdial_call_devices`) runs when the hub deploys.
- Calls stay off until `SUPERDIAL_AGENT_URL` and `SUPERDIAL_AGENT_TOKEN` are set (see
  DEPLOYMENT.md → superdial calls). A bridge room needs
  `scripts/superdial-call-power-levels.ts --apply --room <id>` once before a person can join a
  call in it.
- Update the node binary on a station's node before installing agentpod-live there, then
  `fleet bench stage set NAME --repin` for any bench stage on that node. A root-profile station
  installs the plugin on its host with `apn hermes-live enable --profile default --apply` and a
  gateway restart.

### Added

- Calls with bridge-mode agents (superdial): the hub notices a person's
  `org.matrix.msc3401.call.member` in a bridge agent's room and asks superdial-agent to join as
  the agent's `SUPERDIAL` call device, minted once by appservice login and kept encrypted; it
  answers SuperExchange's `POST /internal/superdial/membership`, takes superdial-agent's
  `POST /internal/superdial/turns/{turn_id}/cancel`, and sends each spoken turn's reply to the
  call instead of a voice note. With calls on, new bridge rooms let members publish call
  membership.

### Fixed

- An agent's crypto machine is fed only its own device's one-time-key counts, fallback key types
  and to-device messages; a second device of the same agent no longer overwrites them.
- The Hermes version probe reads an editable git install's release from the tag
  its checkout sits on (the checkout `direct_url.json` names, HEAD exactly on a
  release tag, tracked files unchanged). Hermes's git installer leaves package
  metadata saying `0.0.0`, so `apn hermes-live` and the Console's plugin panel
  refused agentpod-live on every such station. A checkout between tags or with
  local changes still reads `0.0.0` and is refused.
- `apn hermes-live --profile default` is the Hermes root profile, `~/.hermes`,
  whose gateway is `hermes-gateway.service`, as Hermes itself names it. It looked
  for `~/.hermes/profiles/default`, which Hermes never creates.

### Changed

- agentpod-live is installable on Hermes up to 0.23.4 (was 0.21.5); the plugin's
  contract passes on v0.23.4 and v0.23.1.

## v0.1.134 — 2026-11-26

### Upgrade notes

Remote bench access, milestone 2. Remote execution is off until an operator sets a
stage to `--execution remote`; every existing stage stays `one-shot`.

- Migrations 0139 and 0140 run when the hub deploys.
- Update the node binary on production nodes before any stage is set to `remote`.
  After a node binary change, `fleet bench stage set NAME --repin` is needed.
- While a station is attached to a remote stage, resuming or retiring its attempt
  closes every session on it, including a workspace admin's Console chat.
- Sessions that Hermes's own messaging platforms open on a remote-stage station are
  not gated by `station_in_bench`.

### Added

- `fleet bench stage add|set --execution one-shot|remote --bench-node NODE`: a
  bench stage chooses how its agent works in the card's bench. `one-shot`, the
  default for every existing and new stage, is unchanged. A `remote` stage writes
  its registry profile on the bench node with launch `remote-v1` and no worker,
  and its checkpoint profile names the station and its own node as `executor`.
  The hub refuses it when the bench node lacks `bench.remote.credential`
  (`BENCH_NODE_UNSUPPORTED`), the station's node lacks `bench.remote.attach`
  (`STATION_NODE_UNSUPPORTED`) or the station is not Hermes
  (`REMOTE_HARNESS_UNSUPPORTED`). Only the configuration is stored here; the
  remote attempt itself comes in a later change. Migration 0139 adds
  `bench_stages.execution` and `bench_node_id`.
- The hub runs a `remote` bench stage's attempt. After admission it attaches
  (`attach_pending`: the station's public key from its node, a certificate
  from the bench host's node, the station pointed at the bench), then the
  station's agent works in one ACP turn opened afterwards with the bench's
  workspace root as its cwd (`working`); the end of that turn is "done". The
  hub renews the certificate when less than ten minutes remain, and heartbeats
  the run only while the agent is alive and its node still holds the
  attachment. `finish_pending` hands the agent's report to the bench host's
  node, which checkpoints, stops and releases; a tree with uncommitted or
  untracked files is sent back to the agent twice with SuperBench's own
  words, then the run fails. The settlement is unchanged: `execution.id` is
  the lease's remote execution and `workerResultSha256` the digest of the
  report. The hub's current decision now decides the node's `attach` and
  `finish` on the retained binding and request bytes. While a station is in a
  remote phase, no roster loop for it claims other board work. Migration 0140
  adds `checkpoint_dispatches.remote` (no certificate, key or token).
- A remote bench stage survives a lost agent, a run end and a hub restart. A
  turn that ends without the agent ending it, or whose node stops holding the
  attachment, is no longer heartbeated, and the hub never fails or releases
  the run itself: SuperPipeline reclaims it. A run the board ended (reclaimed,
  or blocked or failed by the agent through the board tools) makes no
  checkpoint: the bench host's node is told, stops and releases, the agent's
  session is ended and its station detached, and the attempt is retired
  `run_ended`. After a hub restart the agent is told once, in a fresh session,
  to continue, while its station is online and the stage's time limit (which
  counts from the first turn, across restarts and dirty-tree retries) has time
  left, and only once the station's node confirms every earlier session's
  process closed and holds the attachment (the station is attached again when
  it does not, or when its certificate is ending). A superseded remote
  attempt, and one an operator settles, detach too. A boot or reconnect close
  of an orphaned agent process the node did not confirm now keeps its marker,
  so it is closed again. A detach that did not
  confirm keeps the station busy until the detach sweep, every five minutes
  with the bench clearing, gets an answer from the agent's node. A failing
  re-attach after a dirty tree waits a minute between tries.
- Node verbs `bench.identity.ensure` and `bench.remote.attach|detach|status`,
  advertised as `bench.remote.attach`: a Hermes station gets its own bench SSH
  key (private half on the node only), and attach writes the bench certificate
  beside it, pins the bench host key in the `known_hosts` file ssh itself names
  for the bench (`ssh -G`; refused `unavailable`, with nothing written, when
  that is `none`, `/dev/null`, a symlink or behind a `HostKeyAlias`) and
  points the profile's `terminal:` section at the bench, `cwd` included.
  Detach restores `config.yaml` and `known_hosts` byte for byte (a
  `known_hosts` the attach created is removed again), or leaves a
  terminal section someone else has since changed (`terminal_changed`). Attach
  refuses a profile that would copy credential files to the bench, or one
  without `agentpod-live` 0.3.0 or later enabled (`plugin_missing`). It
  journals before its first edit, so an attach a crash left half done is undone
  by the sweep, which also detaches five minutes after a certificate lapses.
  Neither verb restarts the gateway.
- `fleet bridge checkpoint-detached ATTEMPT --evidence TEXT` (`POST
  /api/admin/checkpoint/attempts/:id/detached`, workspace owners and admins):
  the escape for a detach the station's node refuses for ever, which keeps an
  ended remote attempt's station busy. After restoring the station's terminal
  by hand, the operator records the detach as confirmed; the hub asks no node,
  audits the evidence, and refuses an attempt still in progress.
- `agentpod-live` 0.3.0: while its profile is attached to a remote bench, the
  plugin rewrites replace-mode `patch` calls into the equivalent V4A patch (the
  only form ACP edit approval can preview remotely), blocks `replace_all` with
  a hint toward V4A, and tells each new session which bench and directory it
  works in.
- A remote bench stage that fails, or whose run ends, after its agent changed the
  bench: the bench host's node checkpoints a clean tree before it releases the
  lease, so the agent's commits are kept (the card still reports the failure).
  A dirty tree is never discarded. The attempt waits `remote.held_dirty`,
  keeps its station busy, says on the card (once per hub process) that the
  bench needs an operator (stop_admin, renew_admin, run, release), and ends as usual once an
  operator has released the lease. A SuperBench release that discards a dirty
  tree is not built yet. New page: "Remote bench stages".

### Changed

- While a station is attached to a remote bench, resuming its turn after a hub
  restart, or retiring its attempt, closes every session on that station,
  including a workspace admin's Console chat.
- While a remote bench stage holds a station (from its claim until its detach
  is confirmed), the hub opens no other session on it: a Console chat is
  refused 409 `station_in_bench`, a Matrix room is told "This station is working
  in a card's bench; try again when the stage finishes.", and an editor's ACP
  proxy open is refused the same way. Only the stage's own turn opens. Sessions
  that Hermes's own messaging platforms open are outside the hub and share the
  bench; turn those platforms off on a station that serves remote stages.
- `bench.remote.attach` logs which `known_hosts` file it pinned the bench host
  key in, and whether it created that file.

### Fixed

- A remote stage whose attempt failed on the station's node or in the hub
  (an attach refused for `credential_files`, say) no longer leaves the bench
  lease held. The bench host's node is told, and the hub's decision answers
  `stale_owner` for a failing or failed remote attempt.
- A remote stage's run the board ended (a card moved, a run reclaimed) no
  longer leaves the bench leased: the hub's decision now answers the bench
  node's status `stale_owner` once the board says the run ended.
- `bench.reclaim` clears a settled remote stage's bench. It answered
  `unsupported` for every remote stage, so finished cards kept their benches
  until capacity ran out.
- A retired remote record never checkpoints a stopped lease, which left the
  checkpoint pending and the bench unrecoverable by `renew_admin`.
- A failure closed `run_ended` no longer fails on the board's null fields
  (`INVALID_CHECKPOINT`), which kept a released attempt open.
- A remote turn in `ask` or `accept-edits` mode waits for its question's answer
  instead of ending `unanswered` a second after asking. While a question is
  open the board shows the run waiting, which the checkpoint context check
  refused; the turn now reads its run's questions from the run view. Why a
  question ended the turn unanswered is logged.
- `bench.remote.attach` refuses (`unavailable`, nothing written) when the
  `known_hosts` path `ssh -G` names contains a space or a quote. `ssh -G`
  prints such a path unquoted, as several words, and attach pinned the first
  word: a file ssh never reads, so Hermes's `accept-new` trusted the first host
  key that answered. Every path on the line must now be a clean absolute path,
  and a node whose user's home directory contains whitespace is refused before
  ssh is asked.
- An operator's settlement of a checkpoint attempt is audited as soon as the
  retirement is recorded. The audit was written only after the remote stage's
  agent was stopped, which waits on its node and can fail, so a settlement could
  stand with no audit row.

## v0.1.133 — 2026-11-24

### Added

- A card's bench is cleared once the card is done, terminal, cancelled or dormant.
  Every five minutes the hub reads each benched card through its latest run and,
  when the card is `completed`, `rejected` or `failed`, `canceled`, archived or
  deleted, or neither it nor its attempts changed for `BENCH_DORMANT_AFTER_HOURS`
  (default 72, `0` turns dormancy off), asks each node the card used to reclaim its
  bench. Never for a card with an attempt in progress, a held lease or an
  unsettled journal; a failed reclaim only logs and is asked again next sweep.
  Migration 0138 adds `bench_clearances`. SuperBench's own idle grace
  (`fresh_reclaim_idle_hours`) should be set above the hub's dormancy limit, or it
  clears warm benches first.
- The node manages Hermes's `agent.reasoning_effort` as a reconcilable setting
  (`hermes.agent.reasoning_effort`, per profile, restart to take effect), so a station can be
  told to reason, and with `hermes.plugins.stream_reasoning_deltas` to stream its thought
  deltas, through `fleet config` instead of a hand edit. Needs the node at this release.

### Fixed

- A gate SuperPipeline cancels (its card moved by hand or archived while the review
  was pending) now closes its card in chat. The gate sweep reads it as `cancelled`
  and posts treaty's `cancelled` receipt, naming nobody, once; a cancelled gate the
  hub never posted is never posted. Before, the card stayed open and answerable.
  SuperExchange settles it the same way. Needs treaty v0.0.18.

### Changed

- A settled card keeps its bench. The hub no longer asks the node to reclaim a
  card's bench once its checkpoint settles: one card keeps one bench from stage to
  stage and across review bounces, so the next agent finds it warm.
- `fleet bench stage set NAME --keep-bench` now means the hub never clears that
  stage's benches, even once a card is done, cancelled or dormant.
- With the suite's event relay configured (`TREATY_RELAY_DELIVERY_SECRET`), a board's push config
  subscribes none of the eleven decision events: the relay delivers them all, so the push no
  longer duplicates them. Each board's config is re-registered with an empty list within five
  minutes of a restart. A hub without a relay keeps getting them by push, and the relay's own
  `elicitation.pending` config stays. The relay's filter must carry all eleven, as staging's and
  production's do.
- The capability catalog (`/api/catalog/*`) and bridge roster (`/api/bridge/*`) refuse with
  snake-case codes (`not_found`, `invalid_station`, `invalid_board`, `invalid_principal`) instead
  of the free-text `not found` and `invalid station` they answered before, as treaty v0.0.19's
  `capability-catalog` contract says. Statuses are unchanged; no consumer read the old words.
- The push doors (`/public/bridge/superpipeline/push` and `/work`) accept only the
  suite's `x-treaty-signature`. The older `X-Superpipeline-Signature` fallback is
  gone: a push carrying only it is refused (401). SuperPipeline stops sending it in
  v0.0.37; release this only once that version is live.

## v0.1.132 — 2026-11-23

### Fixed

- A SuperPipeline decision event for a board this hub will never carry (on no
  roster here and never dispatched for, such as a board SuperExchange carries) is
  answered `200 {"status":"ignored"}` on both doors instead of 503, so the relay
  no longer spends ten retries on it. A rostered board with no dispatch yet is
  still 503.
- `fleet bench stage add|set` for a stage whose cards choose (`--cards-choose`)
  prints its policy under `cardCheckpointPolicy`, the SuperPipeline stage field it
  goes in; it was printed as `checkpointPolicy`, the field SuperPipeline refuses a
  v2 policy in, and a person copying it got it wrong. A fixed stage still prints
  `checkpointPolicy`. The next step names the field and, for a card stage, says
  to clear `checkpointPolicy` in the same PATCH. `fleet bench doctor` (and its
  `--json` report) names the policy the same way.
- `fleet bench stage set NAME --keep-bench` and `--keep-bench=false` report the
  flip in the reply's `changed` (`keepBench`, before and after); it answered
  `changed: {}`.

### Added

- A settled card's bench is reclaimed. Once the hub records a card's checkpoint
  settlement, it asks the node to reclaim that card's bench (`bench.reclaim`), so
  settled benches stop holding their tree and quota until SuperBench's idle sweep
  and a host no longer fills after a few cards. Per stage and on by default;
  `fleet bench stage set NAME --keep-bench` keeps them. Never for a card with
  another unsettled attempt, a held lease or a bench that is not ready; a failed
  reclaim only logs. A card that comes back gets a fresh bench from its card
  branch. Migration 0136 adds `bench_stages.keep_bench`. The node's user must be a
  SuperBench operator.
- Proposed: a bench stage whose cards choose their repositories (treaty v0.0.16).
  `fleet bench stage add|set --cards-choose [--default-repo N ...]` keeps `--repo`
  as the stage's allow-list and prints a `cardCheckpointPolicy`
  (`run-checkpoint-policy.v2`) for SuperPipeline. Only that stage's claims send
  `checkpointProtocols: [checkpoint-claim.v1, checkpoint-claim.v2]`; the hub
  recomputes each claim's narrowing from the stage policy and its `selection` and
  refuses any difference in digest, order or membership. A claim's repositories
  must be an ordered subset of the allow-list (a fixed stage's still name all of
  it), and the node prepares each card's bench with only its choice, filtered by
  name from the registry's allow-list. A card whose bench exists with another set
  is refused, named: the choice is frozen once the bench exists. Every other
  claimant and every v1 claim is unchanged. See `docs/BENCH_REGISTERED_LAUNCH.md`.

- `fleet bridge add --credential-source station-plane` adds a source row with no
  `--token`. With no `--principal`, `--organization` or `--audience`, the hub fills
  in the station's occupant, the workspace's organization and its own SuperPipeline
  origin (`fleet bridge set KEY --credential-source station-plane` does the same for
  an existing row). The admission checks and the trial exchange are unchanged.
- The node answers `bench.registry.status|set|remove` (capability
  `bench.registry.manage`): the hub writes one stage's profile into the node's
  private coordinator registry, atomically and validated as the whole new file, and
  the coordinator reloads it with no restart. The reply carries the registry's
  `registry_sha256` (the digest of the bytes now installed), the worker and
  coordinator pins against the installed bytes, the bench daemon's reachability and
  free space, and each served target; never a clone URL or an argument. A registry
  may now hold no stage, and `repin` re-pins the worker and node digests after an
  update. Host fields (socket, roots, worker path) are never written from the hub.
- `fleet bench stage add|set|list|rm`: one SuperBench stage set up from the hub.
  `add` creates (or upgrades) the station's `station-plane` roster row, writes the
  node's registry profile through `bench.registry.set`, and builds the hub's
  checkpoint profile from the station, the roster, the hub's own service grant and
  the node's reply, so `registry_sha256` is the node's own and nobody computes it.
  Profiles live in a new `bench_stages` table (migration 0135) and are selected
  with no restart; moving a stage's board is one `stage set NAME --board B`, which
  moves its roster row too. Other stages on the node are re-pinned in the same
  write. No reply, row or audit entry holds a clone URL or a worker argument.
  Upgrade: an empty table changes nothing, and the private profile file keeps
  loading; its profiles are adopted into the table the first time the hub rewrites
  their node's registry. See `docs/BENCH_REGISTERED_LAUNCH.md`.
- `fleet bench doctor NAME | --station S`: one PASS or FAIL line per check before a
  stage's first card, each failure with its next step. It checks the hub's
  coordinator flag, control pair and SuperPipeline audience; the station's occupant
  and node; the node's registry, benchd (reachable, managed, free space on both
  volumes), and the worker and node digests against the installed bytes; the roster
  row, its source, a trial exchange of the agent's grant (`claim`, `run`), the
  run-only MCP token and the owner's dispatch grant; the hub's service grant
  (`checkpoints:submit`, `checkpoints:read`); and the stage's pins against what the
  node serves. It then prints the Accounts and SuperPipeline steps no verb takes and
  the stage's `checkpointPolicy`. It changes nothing and exits 1 on a failure.

- The event relay is a door for all eleven SuperPipeline decision events, not only
  `gate.pending`. An event that arrives by both the relay and the push is acted on
  once, by its shared id `<boardId>:<seq>`, claimed in a new table
  `superpipeline_event_receipts` (migration 0137, pruned after 7 days). The push
  subscription is unchanged.

### Changed

- Org-plane tokens are verified with treaty's `verifyAccessToken`: 30 s leeway on
  `exp`, `nbf` and `iat`; a lifetime over 300 s, a token with no `kid`, a
  `mayDispatch` that is not a prn, or an `ent` without the product is refused. An
  unknown `kid` refetches keys at most once per 30 s. Accounts mints no token these
  rules refuse.
- The push doors verify the suite's `x-treaty-signature` (timestamp, event id and
  body, 300 s window). The older `X-Superpipeline-Signature` is still accepted, only
  when the new header is absent. The doors answer by the receiver status contract: a
  board this hub has not mapped is 503 (was 404), a body that is not the event it
  names is 400, an unknown type is 200 and ignored.
- The hub's SuperPipeline client is held to treaty's `agent-work.v1` and
  `decisions.v1`: responses are read with checks, a claim refusal carries its
  `reason`, pending items with no board are skipped, and chat write-backs time out
  after 10 s.
- Treaty pins move to 0.0.17 (`treaty-contracts`, `-cloudevents`,
  `-ecosystem-identity`, `-matrix-events`). 0.0.16 added the proposed per-card
  repository contracts; 0.0.17 adds contracts for other products and changes none
  of the checkpoint or agent-work files.

### Fixed

- Harness scratch no longer dirties a bench checkout: the registered worker adds
  `/.hermes/cache/` to each bench member's own `info/exclude` before the harness
  starts, so SuperBench no longer refuses the checkpoint as dirty. The tracked
  `.gitignore` is not touched.
- A card whose Hermes run failed on a model error says why, in a closed sentence
  (for example HTTP 401 from the provider), carried by the node as `detail.task`.
  The provider's own text is never copied.

- The `fleet bench stage set|rm` reply field `repinned` is now
  `otherStagesRepinned`: it always named only the other stages on the node moved to
  its new digest, so on a one-stage node it read `[]` while `changed` listed this
  stage's own re-pinned fields.

- A checkpoint run still going no longer logs "checkpoint dispatch refused …
  attempt.unresolved" at warn on every recover read of its status: it holds new
  checkpoint claims as before, said once at info by the orchestrator.

- A checkpoint run longer than the hub's 60 second execute wait no longer pays the
  30 second fault backoff, with a warning, on every card. The benign park (the run
  is still going: `checkpoint.running` on the card) asks the loop to read its
  status again in 5 seconds, bounded at 10, logged at info. Real failures and every
  other timeout keep the backoff.
- A stage changed with `fleet bench stage set` (or `--repin`) reaches the running
  bridge loop. The loop built its checkpoint runtime once, at start, and every later
  cycle refused the new profile as `current.stale`, so no bench card was claimed
  until the hub restarted. The runtime is now looked up at each cycle's start and
  rebuilt only when the installed profile changed; a cycle never swaps its port, and
  an attempt made under the old profile is resolved as superseded.
- `fleet bench doctor` names `--repin`, not `--refresh`, when the node's served
  target differs because the installed worker or node bytes moved (or the registry
  is not served for a stale pin). It warns, with `--stage-id`, about a stage that
  has no SuperPipeline stage id (one adopted from the profile file).
- `fleet bench stage set` replies with `changed`: the stage's own pins that moved,
  each with its value before and after. `repinned` still names the other stages on
  the node moved to its new digest.

- The hub kept the node's `bench.registry.manage` capability: it was missing from
  the contract's `NodeCapability`, so the hello frame's parse dropped it and every
  `fleet bench` verb refused the node as one too old. A contract test now reads the
  node's sources and fails when any capability it advertises is unknown to the hub.
- A card whose run ended after its work was pushed says "the card moved" when
  SuperPipeline ended the run with outcome `moved` (a person's move ends the run
  now), not only when the run was unbound.

- A bridge row with a `station-plane` credential source can hold the run-scoped
  MCP token its harness spends, so an agent on a source row gets its SuperPipeline
  board tools on ordinary cards. Upgrading a token row to a source keeps that token
  and drops only the claim token. A source row still refuses a claim token
  (`fleet bridge set KEY --mcp-token spa_…`). Migration 0134 relaxes the CHECK.

## v0.1.131 — 2026-11-22

No changelog entries were written for this release; its changes are listed in its
release notes.

## v0.1.130 — 2026-11-17

### Added

- Proposed registered bench launch: a registry profile with `"launch": "registered-v1"`
  delivers the worker's task to the payload only as SuperBench finite stdin and
  reads its framed result from sealed stdout, then reads the run's receipt back
  and releases the lease. Lost replies recover through the receipt with the same
  request ID; nothing is resent. Off unless both the coordinator registry flag
  and the profile opt in. See `docs/BENCH_REGISTERED_LAUNCH.md`.
- The coordinator wire can refuse with `capacity_exhausted`; the hub reports it
  by name on the parked attempt and never re-sends prepare or execute.

- The private bench worker has an explicit `hermes-v1` adapter for bounded prompt
  input and binding-matched task results. It requires a separately prepared
  payload-owned Hermes home, executable, provider and model. No dispatcher enables
  it by default; installed access, provider readiness and the producer crossing
  remain separate verification requirements.

### Fixed

- Recognize the proposed SuperBench logical-capacity refusal only for ordinary
  operations at HTTP 422, preserving its bounded diagnostic without redispatch.
  Cancellation errors and unknown response codes remain closed.

## v0.1.129 — 2026-11-16

### Fixed

- Broker replies, failures and stream chunks are accepted only from the authenticated
  node selected for the request. Another enrolled node cannot consume its pending
  reply or close its stream (#885).
- Turn errors retain generic-before-plugin event ordering through finalization.
  Duplicate errors are recorded once; late audit and Salaam recovery results remain
  bound to the original turn and cannot reset a replacement turn (#887).
- An invalid opt-in checkpoint profile no longer interrupts unrelated bridge agents.
  Profile pins are loaded once per configured path, including failed loads, instead
  of rereading a private file on every polling cycle. Restart the Hub after editing
  the same profile file. Ordinary claims with an absent policy serialized as `null`
  retain their legacy behavior; actual checkpoint claims and non-null policies still
  require the dedicated path.

- **A board roster no longer calls a station busy for a parked run.** `GET
  /api/bridge/boards/:boardId/roster` counted `parked` dispatches as work in hand, but #786 parks a
  revoked strict run precisely so it stops holding the roster, and the bridge goes on claiming on
  the station. A placement service read such a station as busy for good. Only `working` runs (a
  run in progress, or one waiting on a permission answer) count now.

- Fixes found while rebuilding the console and checking every page with an accessibility sweep, among them: an open file's tab in Files had its close button nested inside the tab, which screen readers cannot reach (Delete now closes the focused tab, and the cross stays for the pointer); the rendered Markdown preview could not be scrolled from the keyboard; on a phone many buttons, links, radio buttons and checkboxes were smaller than a fingertip; and the Cleanup list's checkboxes could only be hit on the box itself, not on their row.

### Added

- Default-off dedicated checkpoint coordination, with a Hub-only reporting
  credential and authenticated enrolled-node checks. Migration **0131** creates the
  immutable `checkpoint_dispatches` attempt ledger automatically at Hub startup;
  this schema addition applies even with the feature disabled, but inserts no
  attempts or configuration by itself. The new
  `POST /api/nodes/:nodeId/bench-coordinator/current` route returns 404 unless the
  explicit coordinator flag is enabled. Neither the migration nor the route
  provisions a grant, enables a board policy or starts a pilot.
- Release assets include four version-pinned private worker helpers:
  `agentpod-bench-worker-linux-amd64`, `agentpod-bench-worker-linux-arm64`,
  `agentpod-bench-worker-darwin-amd64` and `agentpod-bench-worker-darwin-arm64`,
  covered by `SHA256SUMS`. Publishing these artifacts does not install the helper
  or enable checkpoint dispatch.
- Structured checkpoint diagnostics identify a loaded or unavailable profile
  snapshot, committed attempt phases and parked reconciliation, using closed
  error codes and work identifiers. Credentials, private paths, request/response
  bodies and child output are not logged by these diagnostics.

- **`agentpod_link_artifact` returns a version-pinned link.** Besides `url` (the item, which
  always opens its latest version) it returns `versionUrl` (`/a/<item>/v/<n>`), and the tool and
  the hub's MCP instructions tell agents to attach that, so a gate opens the exact version it asks
  a person to approve.

### Changed

- **The code is restructured into modules, with no change in behaviour** (the modularity work,
  PR #836). The hub's `services/` is 23 modules, each imported through its `index.ts` and
  layered so none imports up; its seven files over 1,000 lines are split (the largest,
  `acp-sessions.ts`, 3,514 lines, is now 21 files); the node agent's harness descriptors are
  one package per harness, and `apn`'s and `fleet`'s command tables and references live in
  `internal/`; the console's station page is split into components. Every split was pinned
  first by characterization tests against the old code. Routes, responses, database queries,
  Matrix, forge and bridge traffic, log lines and CLI output are unchanged.
- **Type-check and lint gates.** CI's `hub` job holds `bun run typecheck` at zero and the tests'
  type errors to a listed file; `pnpm lint:ts` (oxlint, type-aware) and `pnpm lint:go`
  (golangci-lint) are ratchets whose counts may only fall, and shipped TypeScript is clean of
  `any`, empty blocks without a reason, floating and misused promises, unused code and
  unnecessary assertions; the node agent's shipped Go code drops no error without saying so.
  Nothing for operators to do: no configuration, environment, schema or wire change. The hub's
  plain stdout lines (boot, migrations, the sweepers) are deliberately unchanged.
- **The console installs to a phone's home screen**: a web app manifest, the iOS home-screen
  tags, and the AgentPod mark on the dark plate as its icon.

- **The console is rebuilt on vibekit**, the suite's design system. It comes in four vibes (Daylight, Paper, Studio and Quiet), each in light and dark, chosen under Appearance in the account menu. With no saved choice the console follows the sun instead of the OS setting. Navigation stays put as you move between pages, and on a phone it becomes a bottom bar with a More sheet. Tables turn into cards on narrow screens, and every control is at least 44px under 1024px wide.
- **The old colour schemes, font pairings and custom themes are gone.** A person's old light or dark choice seeds the new Appearance setting once; everything else from the old theme settings is dropped.
- Building the console now needs Node 22 or newer (vibekit requires it); there are no new build variables.

## v0.1.22 — 2026-08-12

**Posture** — `apn scan`'s findings become fleet-visible, and, more urgently, become correct. Checking the scanner against real machines found it grading them **A** without opening the files it claimed to check.

### Fixed

- **`apn scan` reported false passes for Hermes and OpenClaw.** Its credential path list named files that exist on no machine we own — `config.json`, `credentials.json`, `gateway.json` — while the real files are `config.yaml`, `auth.json`, `.env`, `openclaw.json` and `gateway.systemd.env`. Not one path matched for either harness, so both graded clean having read nothing. The list is now rebuilt from running machines, and every entry carries the host and date it was verified on.
- **Per-station credentials were never checked at all.** Hermes keeps `auth.json`, `.env` and `config.yaml` in every profile; OpenClaw keeps `agent/auth.json`, `auth-profiles.json` and `auth-state.json` in every agent. A profile with world-readable credentials passed. Findings for these now carry the station they belong to.
- **A file's mode is not the same as its exposure.** A 644 file inside a 700 directory cannot be read by anyone else, and reporting it would be a false alarm. Every finding now requires *effective reachability* — the file grants read to a class **and** every ancestor directory grants traverse to it. Without this, correcting the paths above would have turned a correctly secured machine with 15 Hermes profiles into 15 criticals and a grade of F.

### Added

- **Station config directories are checked for being writable by others.** Files inside can all be owner-only while the directory holding them is group-writable, which lets another user *replace* an agent's credentials — invisible to any file-mode check.
- **`posture.scan`**, a node-level verb, surfaced as a Posture panel on the node page in the console. A station whose own credentials are exposed also shows a banner on its own page; host-wide findings stay on the node page rather than being repeated across every station sharing a harness.
- **Node-level capabilities**, carried in the `hello` frame. Because they ride the handshake they refresh on every connect, so they cannot go stale.

### Notes

- **Observe-only.** Nothing is stored and nothing is remediated from the console; findings carry the exact command to run. Continuous posture with staged remediation is a later horizon.
- **The fix only reaches a machine once that machine runs this release.** Until then `apn scan` there keeps reporting on the old path list.
- Verified on the fleet: superchotu went from ~5 checks to **48**, molt-bot from ~5 to **60** (55 of them per-station). Both still grade A — correctly, and now provably: superchotu's twelve `775` agent directories and molt-bot's fifteen `644` `config.yaml` files all sit under `700` ancestors, so all 27 would-be criticals are suppressed by the reachability rule rather than by luck.
- **No Windows support** — the reachability walk assumes POSIX mode bits.
- macOS binaries remain unsigned ([#228](https://github.com/rakeshgangwar/agentpod/issues/228), blocked on an Apple Developer account), so a macOS node re-prompts for permissions after self-updating.

---

## v0.1.21 — 2026-08-11

**Changesets** — see what an agent changed in a station's workspace without SSHing to the machine. Uncommitted edits, untracked files, and commits not yet on a base, in the console's new Changes tab.

### Added

- **`changeset.status`** — the summary for a station's workspace: the branch, the base, and the uncommitted and committed-not-on-base sides kept separate. They are different situations: one means the agent is mid-flight, the other means finished work is sitting on a machine.
- **`changeset.diff`** — a patch, whole-side or per-file, truncated on a rune boundary with the same contract as `fs.read`.
- **Untracked files are included.** Agents create files constantly and `git diff` shows none of them. Their content is fetched per-file rather than by staging them: `git add -N` would make them visible, but it writes to the index of a workspace an agent may be using.
- **The base says why it was chosen** — `explicit`, `upstream`, `default-branch` or `head`. A surprising diff on a machine you are not sitting at is otherwise unexplainable, and "no upstream, so you are only seeing uncommitted work" is a different situation from "diffed against your upstream". The chosen ref always resolves to its merge base with HEAD, so commits made on the base after the branch diverged do not show up as work the station never did.
- The capability is advertised **only** where the workspace is a git repository and `git` is usable, so stations without one show no tab rather than one that always errors.

### Fixed

- **A station's capabilities are now refreshed when its node connects.** `stations.capabilities` was previously written only at adoption, so a station adopted before a capability existed could never gain it — the node reported it on every detect and the hub kept serving the row it stored at adoption. Any new capability hit this. The refresh updates already-adopted rows only and never inserts; adoption stays an explicit act.

### Notes

- **Observe-only.** Nothing is stored: refresh and you get the workspace's current truth. Content-addressing a change and delivering it are a later horizon.
- **Requires a hub running the matching release.** The `/api/stations/:id/changeset/*` endpoints are new, and **the hub should be deployed before the fleet updates** — otherwise nodes advertise `changeset` to a hub that cannot refresh their stored capabilities, and no tab appears.
- Reads never mutate the repository, and run with `GIT_OPTIONAL_LOCKS=0` so they cannot contend with a working agent's own git operations.
- **No Windows support yet** — path handling assumes POSIX. Submodules report as the pointer moving, which is what `git` itself reports.
- macOS binaries remain unsigned ([#228](https://github.com/rakeshgangwar/agentpod/issues/228), blocked on an Apple Developer account), so a macOS node re-prompts for permissions after self-updating.

---

## v0.1.20 — 2026-08-11

**Doors** — reach a station from any ACP editor. `apn acp` makes a station on another machine look like a local agent to Zed, JetBrains, or anything else that speaks the Agent Client Protocol, including machines behind NAT or CGNAT, because the node dials out.

### Added

- **`apn acp --station <id>`** — spawned by an editor, it pipes the editor's stdio to the hub over WSS. It parses nothing: every protocol decision happens hub-side, where the ACP SDK lives, so `apn` carries no ACP library and no protocol version.
- **`apn acp --list`** — the stations you can attach an editor to, grouped by machine. Lists only stations that can actually host a session; an empty fleet and a fleet with no `acp`-capable stations get different messages, because they need different fixes.
- Attaching to an **existing** session replays its transcript, so joining a conversation mid-flight shows what has already happened rather than a blank pane.
- Permission prompts reach the editor. If the console is attached to the same session, **both are asked and the first answer wins**.

### Notes

- **This is the first release carrying `apn acp`.** On v0.1.19 and earlier the subcommand does not exist and an editor gets `unknown command` (exit 2).
- Requires a hub running **this release or later** — the `/api/acp/proxy` endpoint is new.
- Editor config uses the ACP custom-agent form, e.g. Zed's `agent_servers` entry with `"command": "apn"`, `"args": ["acp", "--station", "<id>"]`, and `AGENTPOD_TOKEN` in `env`. Prefer the environment variable over `--token`: a token on the command line lands in shell history and process listings.
- macOS binaries remain unsigned ([#228](https://github.com/rakeshgangwar/agentpod/issues/228), blocked on an Apple Developer account), so a macOS node re-prompts for permissions after self-updating.

---

## v0.1.19 — 2026-08-11

`apn scan` — a security check for the agent runtimes on a machine, needing no hub, no account and no network.

### Added

- **`apn scan`** checks the two ways an agent runtime gets taken over:
  - **Credential files other users can read.** Known credential paths per harness (openclaw, hermes, claude-code, codex, opencode) are checked for group- or world-readable modes. File *contents* are never inspected — telling someone their keys are exposed should not require reading their keys.
  - **Agents listening on every network interface.** A runtime bound to `0.0.0.0` or `[::]` rather than loopback is reachable by anything that can route to the box. Only agent processes are considered; this is not a general port audit.
- Graded report (`A`–`F`) with a specific remedy per finding, `--json` for scripting, and an exit code usable in cron: `0` clean, `1` warnings, `2` critical.
- A check that cannot determine an answer reports `unknown` and says why. It is never counted as a pass, and never worsens the grade either.

### Notes

- **Scope of the listener check:** harnesses driven over stdio — Codex, Claude Code and OpenCode under ACP — never bind a port, so on a machine running only those this check has nothing to report. It covers agents run in server mode, such as an OpenClaw gateway.
- **No CVE database.** Every check is a property of the machine as it is now, so the binary stays honest without needing updates.
- macOS binaries remain unsigned ([#228](https://github.com/rakeshgangwar/agentpod/issues/228), blocked on an Apple Developer account), so a macOS node will re-prompt for permissions after self-updating.

> Releases v0.1.14 – v0.1.18 were not written up here. They cover the ACP sessions program (multi-session, history, Claude Code and Codex adapters) and the UI revamp; see `git log v0.1.13..v0.1.18` for the detail.

---

## v0.1.13 — 2026-08-08

`apn` service CLI: status/stop/start/restart/logs, `service install`/`uninstall`, a grouped help system, and a thinner installer.

### Added

- **Service verbs** (#199)
  - `apn status [--json]`, `apn stop`, `apn start`, `apn restart`, `apn logs [-f] [-n N]` operate the node-agent's OS service (systemd on Linux, launchd LaunchAgent on macOS) through a new `internal/service.Manager`.
  - `apn stop` is sticky: it stops **and disables** the service so it doesn't respawn on its own; `apn start` re-enables and starts it.
  - `apn status` reports local service state (installed/enabled/running/version) plus hub reachability and credential validity; exits 0 only when both are healthy.
- **`apn service install` / `apn service uninstall`** (#199) — install or remove the platform service directly from the binary, backed by embedded service templates (systemd user/system units, launchd plist).
- **Help system** (#199) — grouped top-level help (`apn`, `apn help`, `-h`/`--help`), per-command help (`apn help <command>`), and did-you-mean suggestions for unknown commands. `-h`/`--help` now gates every command, including `stop`/`start`/`restart`/`run`/`detect`/`version`/`service` — previously only the four commands with a `flag.FlagSet` (enroll, update, status, logs) recognized `-h`; the others executed the real action (e.g. `apn stop -h` used to actually stop the service).

### Changed

- **Installer thinning** (#199) — `install.sh` no longer inlines the systemd unit heredoc or the LaunchAgent plist heredoc, and no longer downloads `agentpod-node.service` for a system install; it downloads the binary, enrolls, then delegates service setup to `"$DEST_BIN" service install`. The `.service` release asset still ships (for direct consumers) — the installer just stops fetching it.
- **`apn update`'s restart delegates to `internal/service`** (#199) — the darwin/linux restart logic in selfupdate now goes through `service.NewManagerForRestart` instead of hand-built `launchctl`/`systemctl` argv.

---

## v0.1.12 — 2026-08-08

macOS installer rootless improvements and launchd-native update restart.

### Added

- **macOS rootless installer** (#193)
  - Installs are now per-user and rootless; sets up a persistent launchd LaunchAgent (`~/Library/LaunchAgents/dev.agentpod.node.plist`) with RunAtLoad and KeepAlive enabled.
  - Logs are written to `~/Library/Logs/agentpod-node.log`.
  - Sudo invocations re-exec as the invoking user, including when the installer is piped (`curl | sudo bash`); installations are idempotent (bootout then bootstrap, with `load -w` fallback).
  - KeepAlive enables one-click self-updates on macOS: the node exits on update, and launchd respawns it.

### Changed

- **Update restart on macOS** (#193)
  - `apn update` now restarts via `launchctl kickstart -k gui/<uid>/dev.agentpod.node` on macOS instead of failing with a systemctl hint; Linux behavior unchanged.

### Fixed

- **Piped-invocation re-exec** (#193)
  - The sudo/darwin re-exec added by this release used `bash "$0"`, which resolves to the literal string `"bash"` (not a file) under a piped `curl | bash` invocation — every re-exec case (macOS root-with-`SUDO_USER`, and the generic Linux sudo escalation) failed with `bash: bash: cannot execute binary file`. Re-exec now re-fetches a runnable copy of the installer when `$0` isn't a real file on disk, so the documented piped one-liners work as shipped. A non-root macOS invocation also no longer wastes a needless sudo re-exec before dropping back to a user install.

### Limitations

- LaunchAgent runs only while the user is logged in; sleep suspends the node until wake (shown offline until login/wake).

---

## [0.1.10] - 2026-08-07

Trustworthy fleet: reconciliation, self-healing enrollment, and release hardening.

### Fixed

- **Heartbeat reconciliation & gateway closure** (#47)
  - Epoch-guarded gateway close: nodes gracefully reconnect when hub restarts (no stale socket held).
  - Heartbeat re-register: nodes refresh their registration on each heartbeat, catching enrollment drift.
  - Boot reset: on startup, hub resets all online nodes to offline (sweeper catchup → reconnect).
  - 45-second heartbeat sweeper: expires silent online nodes (no heartbeat for 3 missed 15s beats) and detects stale registrations.
  
- **Self-healing re-enrollment** (#161)
  - Nodes detect stored credential rejection and automatically re-enroll the next time `enroll` runs (install/boot) — not mid-session.
  - `enroll --force` CLI flag: operators can force re-enrollment to recover from credential drift.
  - New `/public/nodes/credential-check` endpoint: a stateless credential probe (requires `Authorization: Bearer <nodeId>:<nodeSecret>`) used by the agent's self-healing enroll to check whether its stored credential is still valid before deciding to re-enroll.

### Changed

- **Authentication configuration tidying** (#149)
  - Config now reads `BETTER_AUTH_SECRET` and passes it explicitly to `betterAuth()` (was `SESSION_SECRET`, which Better Auth never read).

### Improved

- **Release pipeline hardening** (#188)
  - Release workflow now retries failed release-asset uploads up to 3 times (transient network flakes); arch builds themselves are not retried.
  - SHA256SUMS generation is decoupled from individual binary builds; SUMS and static assets still publish even if one arch hard-fails.

---

## [0.1.0] - 2026-06-29

First tagged release of AgentPod **as a fleet/facilities console for agent runtimes**. The OpenCode era is frozen at [`v0.0.4-opencode`](#legacy-v004-opencode).

### Added

**Attach-first node-agent**
- Go static binary that dials out to the hub over WSS — no inbound ports, works behind NAT/CGNAT.
- Auto-reconnect with exponential backoff; heartbeat-based health.
- Systemd service unit with hardening directives; install script (`scripts/install-node-agent.sh`) is idempotent.
- Enrollment flow: operator mints a token → `agentpod-node enroll --hub <url> --token <token>` → node registers and opens the tunnel.

**Observe capabilities (read-only)**
- **Inventory** — enumerate stations (runtimes) per node, recursively; advertise per-station capabilities.
- **Health** — status (running/stopped/crashed), CPU/RAM/disk, uptime, restart count, last activity.
- **Logs** — live-tail and history via the harness's native log source; streamed as framed messages over the node tunnel.
- **Filesystem (read)** — list, read, download; path-jailed to the station's workspace root.

**Write operations + durable terminal**
- **Filesystem write** — write, rename, delete, upload; all operations audited.
- **Terminal** — interactive PTY shell scoped to the station workspace; durable and reattachable (node-agent holds the PTY master with scrollback buffer; tmux/dtach used when available).
- **Config edit** — read/edit known config files with automatic backup, diff preview, and clobber detection before every write; restore from backup.
- **Lifecycle** — start / stop / restart per station (harness-appropriate: Hermes process tree, OpenClaw systemd unit, etc.).
- **Cleanup** — per-station disk usage summary; prune caches, rotate logs, reclaim space.

**Harness descriptors**
- Descriptors ship for: **Hermes**, **OpenClaw**, **Claude Code**, **Codex**, **OpenCode**.
- Each descriptor wraps the harness's native CLI/API for detection, enumeration, path resolution, lifecycle, and logs — no hub logic in descriptors.

**Remote / hosted + Matrix identity**
- Subdomain cookie sharing (`Domain=.<your-domain>; Secure`) so the console (`console.`) and hub (`hub.`) subdomains share a session — the console deploys on Cloudflare Pages, the hub on a VPS, both under one registrable domain.
- Hermes stations: Matrix ID display + `matrix.to` deep-link in the station detail panel.

**Provisioning**
- Pluggable `provisioner` driver interface.
- **Docker driver** (dogfood-proven): provisions containers from `agentpod-node:local` (plain) or `agentpod-node-opencode:local` (OpenCode preloaded, opencode-ai@0.5.5); container auto-enrolls via `PROVISIONING_HUB_URL`; station auto-adopted immediately.
- **Cloudflare Sandbox driver**: implemented; live-unverified (see Known Limitations).
- Destroy: stop + remove container; clean up hub registry.

**Unified responsive console**
- Fleet-first information architecture: node list → station tree → capability panels.
- **Cmd-K palette**: quick navigation and actions across the fleet.
- **Activity ticker**: live feed of recent operations (file writes, terminal sessions, lifecycle events, config edits) with jump-to-station.
- Connect banner for offline/disconnected nodes.
- Legacy routes (`/projects`, `/workflows`) removed.

**Hub**
- Bun + Hono backend with Drizzle + Postgres (pgvector dropped).
- Better Auth with Drizzle adapter; first user auto-becomes admin, signup closes after first user.
- Node gateway: WSS endpoint + in-process broker (`node → socket` map).
- Enrollment token minting + validation.
- Audit log for all write operations.
- Hub auto-runs Drizzle migrations on startup.

### Known Limitations

- **Single-operator only.** v0.1.0 ships one admin account (tenant-of-one). The data model carries owner/tenant scope and is multi-tenant-ready, but org management, tenant-isolation enforcement, signup/onboarding for others, and billing/quotas are **out of v0.1.0**. Multi-tenancy is a deliberate post-release effort targeting **v0.2.0**.
- **Cloudflare provisioning live-unverified.** The Cloudflare Sandbox driver is implemented but has not been smoke-tested against a live CF Sandbox environment. Use the Docker driver for production provisioning.
- **No repo-clone / credential-injection in provisioning.** Provisioned containers start with the node-agent and harness binary only; cloning a repo or injecting API keys into the container is not yet automated.
- **Phase 2 legacy cleanup pending.** Hub OpenCode backend, `docker/` images, `cloudflare/worker`, Tauri removal, and `config/` infrastructure retirement (#135–139) are deferred to a post-v0.1.0 milestone.

---

## Legacy: v0.0.4-opencode

The previous AgentPod product (OpenCode-based cross-platform sandbox application: Tauri desktop, Docker containers, OpenCode AI coding agent) is frozen at tag **`v0.0.4-opencode`**. That codebase is recoverable from git history; archived documentation is under [`docs/archive/`](./docs/archive/). No parallel maintenance is planned.
