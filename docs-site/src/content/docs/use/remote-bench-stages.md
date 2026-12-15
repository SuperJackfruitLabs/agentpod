---
title: Remote bench stages
description: Letting a station's Hermes agent work in a card's bench over SSH, what it needs, what happens on a card, and what an operator does when a bench is held.
---

A bench stage normally runs its work as one task on the bench host (`one-shot`). A **remote**
stage instead lets the station's own agent work in the card's bench: the agent stays on its node,
and its terminal and file tools reach the bench over SSH, through a short-lived certificate the
bench host issues for the card's lease. When the agent ends its turn, the bench is checkpointed and
the card settles the same way a one-shot stage settles.

Remote stages work with Hermes stations only.

## Setting one up

```sh
fleet bench stage set NAME --execution remote --bench-node NODE --repin
fleet bench doctor NAME
```

`NODE` is the node on the bench host. It must advertise `bench.remote.credential`, and the
station's node must advertise `bench.remote.attach`. The station's node and the bench node can be
the same machine. The printed `checkpointPolicy` still names the bench node as `nodeId`.

For a remote stage, `doctor` also asks the station's node to check the station's Hermes. It
checks the terminal backend, credential files, the SSH control socket path, the plugin, the ACP
and MCP extras and a model credential, and prints each as a `station:` line. Each item is explained under the next heading.
That needs a station node that advertises `bench.remote.preflight`; an older one gets a single
failing `station: Hermes preflight` line saying to run `fleet nodes update`.

### The stage's policy on the board

The stage's SuperPipeline policy (`checkpointPolicy`, or `cardCheckpointPolicy` for a stage whose
cards choose) is printed by `stage add`, `stage set` and `doctor`, for a person to set on the
board. When several agents serve the same board stage, register each one's stage with the same
`--stage-id`: the printed policy is then one policy naming every agent and station, and the reply
names any other field the stages disagree on. Give `--allow-unchanged` to a stage whose work makes
no commit, such as reproducing a bug or verifying a commit, so it settles instead of being refused.
`doctor` compares the board's stored policy with the printed one and names each difference. It
reads the board with the stage agent's own credential, which needs SuperPipeline's `read` scope.

To check a station before its remote stage exists, name the bench node the stage will use:

```sh
fleet bench doctor --station STATION --execution remote --bench-node NODE
```

It checks what `stage add` would refuse about the placement (`remote:` lines), runs the Hermes
preflight on the station's own node, and asks `NODE` for the registry and the bench daemon. A row
that still claims with a token is not a failure here: it is reported as the row `stage add` will
switch, with the result of the switch's trial exchange (see [The agent's sign-in](#the-agents-sign-in)).

Switching a stage to `remote` clears its worker and worker arguments. Switching back needs
`--execution one-shot --worker PATH [--worker-arg A ...] --launch registered-v1`.

### The agent's sign-in

A stage dispatches through the station's roster row for its board, the same row that claims the
board's ordinary cards. The stage needs that row to sign in as the station's occupant
(station-plane sign-in), so `fleet bench stage add` switches a row that still claims with a token.
From then on every claim on the board uses the occupant's grant.

- **Checked first.** Before anything is written, `stage add` checks the switch as `fleet bridge set
  --credential-source station-plane` would: the occupant, the organization, and a trial exchange
  of the occupant's grant. A grant missing the `claim` or `run` scope refuses the whole `add`
  (`ROSTER_SWITCH_REFUSED`), naming the scope, and the row keeps claiming with its token.
- **Check a whole workspace.** `fleet bridge switch-check` lists every row that still claims with a
  token and whether the switch would pass. It writes nothing.
- **A way back.** A switched row keeps its old claim token, encrypted, until its first claim on the
  new sign-in is accepted. Until then `fleet bridge restore-token KEY`, or `fleet bench stage rm
  NAME --restore-token`, returns the row to that token. After the first accepted claim the token is
  forgotten, and going back needs a new one.

### Before the first card

- **`--repin` after every node binary change.** The stage's registry pins the node's own binary.
  After an update, `stage set` refuses with `coordinator_pin` until it is repinned, and `doctor`
  reports `the node's registry is not served (coordinator_pin)`.
- **The stage names its agent.** A bench node that advertises `bench.registry.principal` keeps the
  station's occupant in the stage's registry profile (`principal_id`) and names it to SuperBench as
  the agent the card's bench and its lease are for, when SuperBench advertises `agent_principal`.
  `stage add` and `stage set` write it; a `--repin` also writes it for every other stage the node
  serves that lacks it. After the station is re-staffed, `doctor` lists `principal` among the stale
  pins, and `stage set NAME --refresh` writes the new occupant. A stage still served from the legacy
  profile file gets no `principal_id` (and its agent no forge token on the bench node) until it is
  adopted into the hub's table, which any `fleet bench stage set` on it does. Once written, a
  principal is not cleared by leaving it out of a later write; only another principal replaces it.
- **The `agentpod-live` plugin, 0.3.1 or later, in the station's Hermes profile.** An attach
  refuses with `plugin_missing` without it. Hermes builds an edit's approval diff from a file on
  its own machine, so while a station is attached the plugin does two things. It rewrites
  replace-mode `patch` calls to V4A patches and adds a short note to the system prompt. And when
  the station shares the bench's host, where the bench's files are private to the payload user,
  it treats a bench file the gateway cannot read as absent there, as it is on any other host.
  Before 0.3.1 every `write_file` and V4A patch was denied on such a host.
  - **On the node**, as the node's user: `apn hermes-live enable --profile NAME --apply`, then
    restart the station's gateway. `default` is the Hermes root profile (`~/.hermes`, gateway
    `hermes-gateway.service`); any other name is `~/.hermes/profiles/NAME`.
  - **Through the fleet**: `fleet plugins plan --station STATION --action enable`, then `fleet
    plugins apply` with the plan's digest, then restart the station. The Console's plugin panel does
    the same. Both need `apn plugin-management enable && apn restart` on the station's node, and a
    caller whose grant may change what agents reach (otherwise 403, "You do not have permission to
    change this agent").
  - Both refuse a Hermes outside the plugin's tested range, today 0.21.3 to 0.23.4.
  - A Hermes installed from a git checkout in editable mode reports its version as `0.0.0`. It is
    judged by the release tag the checkout sits on. A checkout between tags, or one with changed
    tracked files, keeps `0.0.0` and is refused.
- **No credential files.** Hermes copies a profile's credential files to the remote side, and its
  own deny-list does not cover the profile's configuration list. An attach therefore refuses with
  `credential_files` when:
  - `terminal.credential_files` is not empty, or
  - **any** skill under the profile's `skills/` declares `required_credential_files`, whether or
    not it is enabled. A stock Hermes install includes one (`productivity/google-workspace`).
    Move such a skill out of `skills/` for a station that serves a remote stage.
- **Hermes's ACP and MCP extras.** The hub drives the turn over ACP, and the agent reports to the
  board through its `superpipeline` MCP server. A Hermes installed without its extras fails the
  first turn (`ACP connection closed`), or loses its board tools. The check imports both the
  way Hermes starts: a `hermes` launcher that answers `--print-runtime-command` (a chain of sh
  scripts) is asked for the Python and bootstrap it runs, and an older `hermes` that is itself a
  Python script is checked under its shebang's interpreter. Install both into the environment
  `hermes` runs under, at the versions Hermes pins. A Hermes that selects its own dependency
  environment at each start takes them through its installer or `hermes update`. For a
  root-owned virtual environment install: `sudo uv pip install --python
  /opt/hermes-agent/.venv/bin/python agent-client-protocol mcp`.
- **A socket path that fits.** Hermes's SSH backend keeps one connection to the bench open through
  a control socket in its temp directory, which for a named profile is
  `~/.hermes/profiles/NAME/cache/scratch`. The socket's path, plus the 17 characters ssh adds
  while it creates it, must fit the 107 characters Linux allows. With a home of `/home/agentpod`
  that is a profile name of about 11 characters. The node therefore checks the length for every
  remote bench session (it keeps 4 characters spare). When the path would not fit, and only then,
  that session gets `TMPDIR`, `TMP` and `TEMP` pointed at a directory of its own,
  `~/.ap-tmp/<12 hex>` under the node user's home (mode 0700). The node removes the directory
  when the session ends, and removes any a stopped node left behind when it starts. Ordinary
  sessions of the same station are launched unchanged. The `station: SSH control socket path`
  line reads:
  - PASS with the length, when the path fits as it is.
  - PASS with `short temp dir will be used`, when the session will get its own directory.
  - FAIL when even that would not fit: the node user's home is longer than 32 characters. Run
    the node as a user with a shorter home, or set `TMPDIR` in the node's environment to a short
    directory of its user's. Hermes keeps a temp directory its caller set.
- **The station's own model credential.** The turn runs on the station, so its Hermes needs a
  model provider of its own: `hermes auth`, or the provider's key in the profile's env file.
  Without one the attempt ends with `remote.turn.error` ("No usable credentials"). `doctor` names
  the credentials it finds, never their values, and only warns when it finds none, since a
  provider can authenticate another way.

## What happens on a card

1. **Attach.**
   - The station's node holds one SSH key for the station and sends the hub only its public half.
   - The bench host's node asks SuperBench for a certificate bound to the card's lease.
   - The station's node pins the bench's host key and points the station's terminal at the bench.
     The terminal's working directory is the card's workspace root.
   - The pin goes in the `known_hosts` file that ssh itself names for the bench (`ssh -G`, as the
     node's user), so it holds whatever `$HOME` or the user's ssh configuration say. When ssh names
     no file a pin can live in (`none`, `/dev/null`, a symlink, or a `HostKeyAlias` for the bench),
     the attach is refused `unavailable` and nothing is written.
   - `ssh -G` prints file names separated by spaces, so a name with a space in it cannot be read
     back for certain. The attach is refused the same way when the node user's home directory
     contains whitespace, or when ssh names a file that is quoted, holds whitespace, or is not a
     clean absolute path. Give the node user a home without spaces, or name a plain
     `UserKnownHostsFile` for the bench in its ssh configuration. A custom `UserKnownHostsFile`
     whose own name contains a space followed by `/` still reads as two files: avoid one.
   - The node logs the `known_hosts` file it pinned, and whether the attach created it.
   - No certificate, private key or lease token is stored by the hub.
2. **The turn.**
   - The hub opens a fresh ACP session after the attach, with the workspace root as its working
     directory.
   - The card's attempt shows the agent's work as it does on any other stage: its tool calls and
     their results (terminal commands, file reads and edits, skills, MCP calls), its thoughts and
     its replies, between the checkpoint's own steps. They reach the card through the hub, so they
     do not need the `agentpod-live` plugin's Matrix streaming.
   - The agent's own end of turn means "done". The agent commits its work in the workspace's
     repositories and does not push. The checkpoint pushes it, from the bench host, to the branch
     `card/<card id>` in each repository.
   - When the station has the board tools, the card's prompt tells the agent to record its handoff
     and outcome with `superpipeline_complete`, then end its turn. On a checkpoint stage that call
     settles nothing: SuperPipeline checks the handoff against the stage's completion rule at once
     (so a missing field is refused while the agent can still add it) and keeps it on the run. The
     outcome is `pass`, or `changes-needed` with `findings`, which sends the card back to the
     stage's return stage. An agent that cannot finish calls `superpipeline_block` with the reason.
     A turn that simply ends counts as finished.
   - At the end of the turn the hub reads what the agent recorded under the run's lease. Its named
     fields go in the finish report beside the turn's own `summary`, `station` and `session` (the
     agent's win), and its outcome is kept for the settlement; the hub's `branch` is never the
     agent's. With nothing recorded the handoff is the turn's own and the outcome `pass`, as
     before. A recorded handoff larger than the finish report carries (32 KiB) fails the run
     (`remote.handoff`).
   - The hub renews the certificate when less than ten minutes remain. It heartbeats the run only
     while the agent is alive and its node still holds the attachment.
3. **Finish.**
   - The bench host's node checkpoints the bench, stops and releases the lease, and the card
     settles. Its `execution.id` is SuperBench's remote execution.
   - The stage's handoff carries the agent's `summary`, its `station` and `session`, and `branch`:
     `card/<card id>`, the branch the checkpoint pushed. The hub sets `branch`; the agent cannot
     change it. The card's references link each repository's checkpointed commit.
   - A tree with uncommitted or untracked files is refused. The agent is attached again in a fresh
     session and asked, twice, to commit or remove them, with SuperBench's own message.
   - After that, when the bench host's node advertises `bench.remote.discard`, the hub has
     SuperBench **discard** them: the workspace goes back to its last confirmed checkpoint, and
     SuperBench keeps everything it removed (uncommitted changes, untracked files, and commits made
     after the checkpoint) on the bench host under a discard id. The finish is then sent again and
     the card settles or fails as usual; the settlement's handoff field `discarded`, or the
     failure's reason, names the discard id and the first paths it removed in each repository. A
     stage that needs a change still fails `settlement.unchanged` when the discard left nothing.
   - The hub fails the run instead, with the lease held for an operator, when the node does not
     advertise `bench.remote.discard` or its SuperBench predates discard (`remote.dirty`, as
     before), and when SuperBench refuses to discard: no confirmed checkpoint
     (`discard.no_checkpoint`), a stray entry in the workspace root (`discard.root_entries`),
     unmerged paths (`discard.unmerged`), changes too large to keep (`discard.too_large`), or any
     other refusal (`discard.<code>`). A discard that did not finish (`discard.in_doubt`) names
     what SuperBench kept; the workspace needs inspecting before the bench is released.
4. **Detach.** The station's terminal configuration and `known_hosts` go back to the bytes they had
   before the attach. A `known_hosts` (and `~/.ssh`) that the attach created is removed again.

The turn's time limit is the stage's task timeout, 30 minutes unless the stage sets another. It
counts from the first turn, across hub restarts and dirty-tree retries. Work longer than that is
cut off and the run is reclaimed. A stage that installs dependencies or runs a long suite on a cold
bench can have up to an hour:

```sh
fleet bench stage set NAME --task-timeout 50m
```

It takes `5m` to `60m`; an hour is the bench task's own ceiling. A change applies from the next
card: an attempt already running keeps the limit it was claimed with. `fleet bench doctor NAME`
prints the stage's limit as `stage: task timeout`.

Questions work as on any stage. In `ask` or `accept-edits` mode, a permission request the mode
does not answer is asked on the board. The turn waits up to the roster row's permission wait for
the answer.

While a station is attached to a bench, resuming its turn after a hub restart, or retiring its
attempt, closes **every** session on that station. That includes a workspace admin's Console chat.

### A stage that only checks the work

A stage that reviews or verifies a card, and makes no change, can run in its own copy of the
card's bench instead of the writer's tree:

```sh
fleet bench stage set NAME --checks-only
```

- Only a remote stage, on a bench node that advertises `bench.remote.checks-only`. It implies
  `--allow-unchanged`, and the stage settles the writer's checkpoint unchanged.
- At the claim the hub checks that the stage's bench host holds the card's workspace: the host of
  the card's latest attempt that pushed a checkpoint. On any other host, or for a card that no
  stage has checkpointed, the attempt fails before anything is prepared
  (`checks_only.other_host`, `checks_only.no_writer`). It never falls back to the writer's tree.
- The bench host's node leases and checkpoints the card's bench as for any stage, then recovers a
  copy of that checkpoint into a workspace of the attempt's own (SuperBench `recover`, with its
  own task branch, `card/<card id>-check-<digest>`), and the agent attaches to the copy. Build output,
  installed dependencies and local configuration the writer left in its tree are not in the copy.
- The agent records its outcome with `superpipeline_complete` (pass, or changes-needed with its
  findings), and that is the settlement's outcome.
- At the finish the node checkpoints the copy, then releases and reclaims it. A commit in the copy
  fails the run (`remote.committed`), naming the repositories. A dirty copy gets the same retries
  as any tree, the agent being told to remove the files, and then the same discard.
- The copy is also released and reclaimed when the attempt fails or its run ends. A copy whose
  release SuperBench refuses, and that discard cannot clean (or a SuperBench without discard), is
  never left silently: the run fails (`remote.copy_held`, naming the copy's key) or, when it had
  already ended, the card says the copy's key is held, with the operator steps for a held bench
  (below, with the copy's key), and the attempt keeps its station until it is released.
- SuperBench's recovery pushes the copy's branch to every repository. The forge's limit for a
  bench host's deploy key lets it push `card/*` but delete nothing, so the branch stays after the
  copy is reclaimed. The hub records it on the attempt (its remote state's `copyBranch`) and says
  it on the card once (`checkpoint.check_branch`); nothing deletes it yet, so whoever cleans up the
  card's branches removes it too.
- `stage list` shows `checksOnly`, a `set` names it in `changed`, and `fleet bench doctor NAME`
  prints `stage: checks only`. A change applies from the next card.

### Other sessions on the station

Hermes reads a profile's terminal when a session opens. A session opened while the station is
attached would therefore work in the card's bench, beside the stage's own agent. So, from the
card's claim until the station is detached, the hub opens no other session on the station:

- A Console chat is refused with "This station is working in a card's bench; try again when the
  stage finishes."
- A Matrix room's message gets the same sentence as a notice, and no session opens. The room's
  next message after the stage opens a session as usual.
- An editor connected through the ACP proxy gets the same refusal.
- Board work for another card waits, as it does for any busy station.

**The hub cannot refuse sessions it does not open.** Hermes's own messaging platforms (its
gateway's Telegram, Discord, Slack and similar adapters) open their own sessions for the profile.
While the station is attached, those sessions work in the card's bench too, and their edits are
checkpointed with the card. Turn the gateway's messaging platforms off for a profile whose station
serves a remote stage.

## Opening the pull request

A remote stage ends with commits on `card/<card id>`, not with a pull request. The bench host holds
no forge credential that can open one: its key can only push git refs. Open the pull request in a
**later stage that is not remote**, so its agent works on its own station:

- Give that stage instructions such as "Open a pull request from the branch in the handoff into
  `main`". The handoff from the remote stage names the branch, and the references name each
  repository and commit.
- The agent opens it through the station's SuperToolkit broker: a `kind: forge` service for the
  repository with the `pull-requests` preset (`POST /repos/{owner}/{repo}/pulls`, with `head` the
  card's branch and `base` the repository's base branch). The station holds no forge token either;
  the broker adds it.
- A review that sends the card back to the remote stage works in the same bench, on the same branch.
  The next checkpoint fast-forwards it, and the open pull request picks the commits up.

The bench host's git access (a deploy key per repository, limited by the forge to the card's refs)
is set up on the bench host, not through the fleet.

## When an attempt fails or its run ends

Whatever ends the attempt (the agent's node refuses the attach, the dirty-tree limit, a lost or
crashed agent, the turn's time limit, or the card moved off the stage), the hub tells the bench
host's node. That node then frees the bench:

- **A clean tree** is checkpointed first, so the agent's commits are kept, and then the lease is
  released. The card still reports the failure; the checkpoint only frees the lease.
- **A dirty tree is never discarded on the way out.** (A discard happens only at the finish, past
  the agent's retries, as above.) The lease stays held, and the attempt waits with the reason
  `remote.held_dirty`.
  - The attempt keeps its station busy.
  - The card says that the bench needs an operator, with the steps below. It says so once per hub
    process, so it can say it again after a hub restart.
  - The hub logs it at warn.
  - The hub asks the bench host's node again on later passes, and never times the wait out. Once
    an operator has released the lease, the attempt ends as usual and the station is free.

### `too long for Unix domain socket`

Every terminal and file call of an attempt failing with `SSH connection failed: unix_listener:
path "…/hermes-ssh/….sock.…" too long for Unix domain socket` comes from a station node older
than the short temp directory above: update it (`fleet nodes update`). On a current node, run
`fleet bench doctor NAME` and read the `station: SSH control socket path` line.

### Freeing a held bench

With a SuperBench that has discard, an operator frees it over the socket, keeping what it removes:

```sh
bench workspace stop_admin --socket SOCKET KEY
bench workspace discard_admin --socket SOCKET KEY
```

The bench host's node then releases the lease on its next try, and the attempt ends as usual. A
tree whose root holds a stray entry, or whose files must be kept in a commit, still needs the root
steps below.

Otherwise, run these as root on the bench host. `KEY` is the card's bench key, which the card's message
names. `SOCKET` is benchd's socket, and `STATE`, `DATA`, `CGROUP_ROOT` and `TIMEOUT` are the
`--state`, `--data`, `--cgroup-root` and `--mirror-timeout` that benchd itself runs with
(SuperBench's `bench` reference, "A stopped lease that cannot release").

1. `bench workspace stop_admin --socket SOCKET KEY`. The lease stays with the attempt's holder;
   `bench workspace status --socket SOCKET KEY` shows the holder.
2. `bench workspace renew_admin --state STATE --data DATA --cgroup-root CGROUP_ROOT --mirror-timeout
   TIMEOUT KEY`. It is a local verb, with no `--socket`. It prints a renewed token for the same
   holder (`grant_token`). Keep it out of logs.
3. `bench workspace run --socket SOCKET --holder HOLDER --request-id FRESH_ID KEY -- COMMAND`, with
   the renewed token in `BENCH_LEASE_TOKEN`. The command commits or removes the stray files, for
   example `rm -f sandbox/notes.txt`. A successful run checkpoints and releases.
4. `bench workspace status --socket SOCKET KEY`. Only if it still shows the lease, run `bench
   workspace checkpoint --socket SOCKET KEY` and then `bench workspace release --socket SOCKET KEY`
   with the same token.
5. Optionally, `bench workspace reclaim --socket SOCKET KEY`. The hub reclaims the bench itself once
   the card is done, cancelled or dormant.

A SuperBench release without discard always needs the root steps above.

### A station whose detach never confirms

An ended attempt keeps its station busy until the station's node confirms the detach. The hub's
detach sweep asks again every five minutes. A node that is offline confirms once it is back. A
node that **refuses** the detach every time (the hub logs `remote.detach.invalid` on each pass)
never does, and the station stays busy.

To free such a station:

1. On the station's node, restore the profile's terminal by hand: put back the `terminal:` section
   the attach replaced (the node's attachment journal under its config directory,
   `bench-attachments/STATION.json`, holds the original lines as `prior`), remove the managed
   `known_hosts` pair the journal names (`known_hosts` and `pinned`), and remove the
   `agentpod-bench.json` file from the profile, the bench certificate (`KEY-cert.pub`, beside the
   `key_path` the journal names) and the journal itself.
2. Record it, with what you checked:

   ```sh
   fleet bridge checkpoint-detached ATTEMPT --evidence "restored the terminal by hand; journal removed"
   ```

The hub records the detach as confirmed and the station takes work again. It asks no node and
changes nothing else, and the workspace's audit log keeps your evidence. It is refused (409) while
the attempt is still in progress (`in_progress`; settle it with `fleet bridge checkpoint-settle`
first), and for a station that is already detached or was never attached (`not_attached`). Only a
workspace owner or admin can run it.

## Watching a card's bench

A workspace owner or admin can look at the bench a card works in, read-only, over SSH. Make a key
for it once (`ssh-keygen -t ed25519 -f KEY`), then:

```sh
fleet bench watch card_0123abcd --public-key KEY.pub
```

The hub finds the card's bench (from the card's newest prepared attempt) and asks the bench host's
node to grant you read access to it and to have SuperBench sign a certificate for your public key.
Your private key never leaves your machine; a `--public-key` file that holds a private key is
refused before anything is sent. The verb writes:

- the certificate beside your key (`KEY-cert.pub`, or `--certificate-out FILE`), where OpenSSH
  finds it for `-i`;
- the bench host's key as one known_hosts line (`KEY-known_hosts`, or `--known-hosts-out FILE`).

Then it prints the command to run, with the bench's working directory and both expiry times:

```sh
ssh -i KEY -o CertificateFile=KEY-cert.pub -o UserKnownHostsFile=KEY-known_hosts \
  -o StrictHostKeyChecking=yes -p PORT USER@ADDRESS
```

What to expect:

- **Look only.** Commands such as `git log`, `ls` and `cat` run; every write fails. You need no
  lease, and you never see another bench.
- **Two clocks.** The certificate lasts 15 minutes. The grant behind it lasts `--hours` (1 to 24,
  8 by default). Run `fleet bench watch` again for a new certificate while the grant lasts.
- **What ends it.** `fleet bench unwatch card_0123abcd` removes your grants on the card's bench and
  prints how many. The grant's expiry, archiving or reclaiming the bench, or the bench host's
  ceiling no longer covering it ends it too. Releasing or stopping the card's lease does not.
- **You watch as yourself.** The grant names the principal `agentpod:<your user id>`, so each person
  holds their own grants and `unwatch` removes only yours.
- **One watch per key at a time.** The default certificate and known_hosts files sit beside the key,
  so watching a second card with the same key overwrites the first card's files. Give
  `--certificate-out` and `--known-hosts-out` for a second one.
- **Audited.** Each watch, and each unwatch that removed grants, is a row in the workspace's audit
  log (`bench_watch`, `bench_unwatch`): who, the card, its bench and node, the principal and the
  grant. The row never holds your key or the certificate.

### On the bench host

SuperBench decides whether watching is allowed at all, and enforces it. The bench host needs:

1. `remote_access` and `remote_watchers` both `true` in `/etc/superbench/activation.json`, then a
   restart of benchd. Without `remote_access` SuperBench answers no remote status, so the node never
   labels a bench and watching is off; without `remote_watchers` the verb says
   `watching is off on this bench host` (409).
2. The node's uid allowed to read remote status: in `BENCHD_OPERATOR_UIDS` (or
   `BENCHD_READER_UIDS`) in `/etc/superbench/benchd.env`. A node that cannot read it is refused 403.
3. One of two ways for the node to grant:
   - **as a coordinator** (recommended): the node's uid listed in `/etc/superbench/remote-policy.json`
     with a ceiling such as `["board=*"]` and a `max_grant_hours` at least the `--hours` you ask for.
     It can then grant watching only on benches it labelled itself, within the ceiling;
   - **as a plain operator**: the node's uid in `BENCHD_OPERATOR_UIDS` and not in that file. It can
     then grant on any bench, with no ceiling.

   A uid listed in the file is always a coordinator, even when it is also an operator.

SuperBench's own guide (remote access, "Watchers") has the file format and the full rules.

Under a coordinator, a card's bench is watchable only if it carries the card's labels, and the node
sets them only when it creates the bench. A bench created before the node and SuperBench both
supported labels has none, and every watch of it is refused 403 (`the card's bench has no labels
yet…`) until it is re-created: once the hub clears it (the card is done, cancelled or dormant), or
after `bench workspace reclaim --socket SOCKET KEY` on the bench host while no attempt holds it. The
card's next attempt then prepares a labelled bench. The same 403 means the ceiling does not cover the
bench, or that `--hours` is more than `max_grant_hours`.

A bench host's node that predates watching is refused with `run fleet nodes update` (409), and an
offline one with 503. A card with no bench yet answers `no bench for this card` (404).

The verbs call the hub's `POST /api/admin/bench/watch` (`cardId`, `publicKey`, optional `hours`)
and `POST /api/admin/bench/unwatch` (`cardId`). Both are a workspace owner's or admin's; a member
is refused 403.

## Known limits

- A turn cannot run longer than an hour, the most `--task-timeout` takes.
- Hermes background processes started on the remote side end within seconds. Ask the agent to run
  long commands in the foreground, under the terminal tool's own limit.
- SuperBench's SFTP view is rooted at the workspace, while commands see absolute paths. Hermes
  never uses `scp`, so this does not affect it.
- Under a SuperBench coordinator, a bench created before labels cannot be watched until it is
  re-created (see "On the bench host" above).
- Rolling the bench host's node back to a release before bench labels needs its cards' benches
  finished first. The node records a card's board and card in its attempt journal when SuperBench
  takes labels, and an older node cannot read that record. Let those cards finish (or reclaim their
  benches) before downgrading the node, and before rolling SuperBench back below the release that
  takes labels: that release refuses a replayed labelled create.
