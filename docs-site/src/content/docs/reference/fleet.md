---
title: "fleet reference"
description: "Every fleet verb and subverb: synopsis, flags, environment, what it needs and how it exits. Generated from the binary."
---

<!-- Generated from the agentpod-fleet binary's command table and source. Do not edit by hand:
     cd apps/node-agent && go test ./cmd/agentpod-fleet -run TestReferencePage -update -->

`fleet` (`agentpod-fleet`) acts on a fleet **as a principal** — a person or an agent — from a laptop, CI or an agent's own workspace. It never uses a node's credential; acting as a machine is [`apn`](/reference/apn/)'s job. For the reasoning behind the split, see [apn and fleet](/use/cli/).

This page is generated from the binary's own command table and source, and a test fails when a verb or flag exists without an entry here. Unless a command says otherwise, every verb that talks to the hub prints the hub's JSON response unchanged on stdout: it is the hub's shape, not a summary of it, so scripts and agents can depend on it.

## Commands

**Signing in**

| Command | What it does |
|---|---|
| [`fleet login`](#fleet-login) | Sign in once; this machine keeps a device credential. |
| [`fleet whoami`](#fleet-whoami) | Who the token says you are, read locally. |
| [`fleet token`](#fleet-token) | Print a five-minute access token for another service's audience. |
| [`fleet logout`](#fleet-logout) | Forget this machine's token and device credential. |
| [`fleet devices`](#fleet-devices) | Where this machine's device credentials are listed. |

**Reading the fleet**

| Command | What it does |
|---|---|
| [`fleet agents`](#fleet-agents) | The agents this token may dispatch. |
| [`fleet stats`](#fleet-stats) | Fleet totals. |
| [`fleet activity`](#fleet-activity) | Recent activity across your stations. |

**Nodes**

| Command | What it does |
|---|---|
| [`fleet nodes`](#fleet-nodes) | The fleet's nodes, with versions. |
| [`fleet invite`](#fleet-invite) | Mint the token a machine presents to `apn enroll`. |
| [`fleet runtimes`](#fleet-runtimes) | The substrate nodes run on: list, providers, create, start, stop, rm. |

**Stations**

| Command | What it does |
|---|---|
| [`fleet stations`](#fleet-stations) | Detect, adopt and unadopt stations; grant one push or forge API access. |
| [`fleet station`](#fleet-station) | One station: lifecycle, cleanup, changeset, files. |
| [`fleet staff`](#fleet-staff) | Put an agent in a station, or take it out. |
| [`fleet config`](#fleet-config) | Declare what a harness setting should be, and see what it is. |
| [`fleet mcp-proxy`](#fleet-mcp-proxy) | Which stations each node's loopback MCP proxy serves, and their secrets. |

**Skills and plugins**

| Command | What it does |
|---|---|
| [`fleet skills`](#fleet-skills) | Skill artifacts, releases, cohorts, canaries and placement. |
| [`fleet plugins`](#fleet-plugins) | Review and apply harness plugin changes on a station. |

**Administration**

| Command | What it does |
|---|---|
| [`fleet settings`](#fleet-settings) | Hub-wide settings: signup, transcription, speech. |
| [`fleet bridge`](#fleet-bridge) | The board roster: which agent claims from which board. |
| [`fleet bench`](#fleet-bench) | Bench stages: a board's checkpoint work on a SuperBench host, set up from the hub. |
| [`fleet principals`](#fleet-principals) | Identities, service principals and their credentials. |
| [`fleet forge`](#fleet-forge) | The forge's access fence, planned from the organization plane's grants. |
| [`fleet grants`](#fleet-grants) | Dispatch authority, as a document (older hubs). |
| [`fleet users`](#fleet-users) | People: list, show, ban, unban, role (older hubs). |

**This binary**

| Command | What it does |
|---|---|
| [`fleet update`](#fleet-update) | Replace this binary with the newest release. |
| [`fleet skill`](#fleet-skill) | Print the skill that ships inside this binary. |
| [`fleet version`](#fleet-version) | Print the version and platform. |
| [`fleet help`](#fleet-help) | Print the verb list and how credentials work. |

## Environment

| Variable | Meaning |
|---|---|
| `$AGENTPOD_HUB` | Hub base URL. Else the hub the stored login (token.json) was made against, else `https://hub.agentpod.dev`. Never taken from a node's config. |
| `$AGENTPOD_TOKEN` | A principal's token to use instead of the stored credential. Checked first; nothing is stored. When it has expired, commands say so rather than falling back. |
| `$AGENTPOD_DEVICE_NAME` | What `fleet login` names this machine in the device list. Default: the hostname. |
| `$AGENTPOD_LOGIN_TIMEOUT` | How long the older hub sign-in waits for the browser, as a Go duration (`90s`, `10m`). Default `5m`. |
| `$BROWSER` | The command `fleet login` opens the sign-in page with (it may carry arguments). `none` opens nothing; the URL is always printed. |

## Exit status

Unless a command says otherwise:

- **0** — the hub accepted the request.
- **1** — no usable credential, the hub could not be reached, or the hub refused or failed the request. Its status and body go to stderr: `401` means sign in again, `403` means this principal may not.
- **2** — a usage error: an unknown verb, or a missing flag or argument. Nothing was sent.

## Credentials

`fleet` resolves a token in this order: `$AGENTPOD_TOKEN`; a cached token that has not expired; the stored device credential, exchanged for a fresh five-minute token. With none of those it prints how to sign in and exits 1. The files live under your user config directory (`~/.config/agentpod/` on Linux, `~/Library/Application Support/agentpod/` on macOS): `token.json` and `device.json`. A device credential is only ever exchanged with the hub and account service that issued it.

Each command below says what it needs. The hub decides; `fleet` performs no permission check of its own and prints the hub's refusal as it came.

## fleet login

Sign in once; this machine keeps a device credential.

```text
fleet login
```

Asks the hub how it signs people in. A current hub names its account service, and `login` runs that service's device flow: it prints a page and a code, opens the page if it can, and waits while you confirm the code in a browser — any browser, so it works over SSH. Approval stores a long-lived **device credential** for this machine and a first five-minute token. Every later command exchanges the device credential for a fresh token, so the browser opens once, not once per lapse.

Against an older hub that issues its own tokens, `login` instead opens the hub's sign-in page and receives the result on a local `127.0.0.1` callback (authorization code with PKCE), then registers this machine as a device at the hub. `$AGENTPOD_LOGIN_TIMEOUT` bounds that wait.

`fleet login -h` prints `fleet help` and opens nothing.

**Needs:** Nothing beforehand: this is how you get a credential. The sign-in itself is the account service's.

**Exit status:** 0 once signed in. 1 when the hub or account service cannot be reached, the code was denied or expired, or a credential could not be stored.

```sh
fleet login
BROWSER=none fleet login   # on a server: print the page, open nothing
```

## fleet whoami

Who the token says you are, read locally.

```text
fleet whoami [--json]
```

Reads the token's own claims — principal, kind, expiry — plus the hub it is for and where the token came from. It does not ask the hub, which is the point: it separates "not signed in" from "signed in, not permitted". A `403` from another verb means the second; this answers the first.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--json` | bool | `false` | Print `principal`, `kind`, `source`, `hub` and `expires` as JSON. |

**Needs:** Any token. It may still have to be resolved, which can exchange the device credential.

```sh
fleet whoami
fleet whoami --json | jq -r .principal
```

## fleet token

Print a five-minute access token for another service's audience.

```text
fleet token --audience URL
```

Exchanges this machine's device credential at the account service for a short-lived (300 s) access token whose audience is URL, and prints only the token and a newline. Pipe it into another tool, for example a bench host that names its own audience: `fleet token --audience https://HOST | bench workspace remote-credential … --id-token-file - WORKSPACE`. The stored token and its audience are not touched. It refuses to print to a terminal, and the URL must be an absolute `https://` one.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--audience URL` | string | — | The absolute `https://` URL of the service the token is for. **Required.** |

**Needs:** A device credential from `fleet login` against an account service.

**Exit status:** 0 with the token on stdout. 1 when not signed in, the account service refused, or stdout is a terminal. 2 for a missing or non-https audience.

```sh
fleet token --audience https://h-0f3a9c.hosts.example | bench workspace remote-credential … --id-token-file - WORKSPACE
```

## fleet logout

Forget this machine's token and device credential.

```text
fleet logout
```

Deletes both stored files. With a device credential from an account service, signing out is **local only**: the service owns the credential, so `logout` prints where to revoke it (its Devices page) and never sends it to the hub. With a credential an older hub issued, it first asks that hub to revoke it, and still signs out locally if the hub cannot be reached.

**Needs:** Nothing.

**Exit status:** 0 once both files are gone. 1 if a file could not be removed.

```sh
fleet logout
```

## fleet devices

Where this machine's device credentials are listed.

```text
fleet devices
```

With a device credential from an account service, prints where the devices that may act as you are listed — the account service's Devices page — and sends nothing to the hub. With a credential from an older hub, prints that hub's list. With no device credential at all (a token in `$AGENTPOD_TOKEN`, say) it asks the hub, and a current hub answers 410, which exits 1.

Subcommands: [`revoke`](#fleet-devices-revoke).

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet devices
```

### fleet devices revoke

Revoke one device credential (older hubs).

```text
fleet devices revoke DEVICE_ID
```

With a device credential from an account service, revoking happens there: this prints its Devices page and exits 1, because nothing was revoked. Against an older hub it revokes one of your own devices; one that is not yours and one that does not exist are the same 404.

| Argument | Meaning |
|---|---|
| `DEVICE_ID` | the device's id, as `fleet devices` lists it |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

**Exit status:** 0 when revoked. 1 when the device is managed by an account service, or the hub refused. 2 without a DEVICE_ID.

```sh
fleet devices revoke dev_0123456789abcdef0123
```

## fleet agents

The agents this token may dispatch.

```text
fleet agents
```

Not every agent in the fleet: the ones the token's signed grant lets it dispatch. The hub reads that from the token itself. Nothing granted is an empty list, not an error.

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet agents | jq '.[].name'
```

## fleet stats

Fleet totals.

```text
fleet stats
```

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet stats
```

## fleet activity

Recent activity across your stations.

```text
fleet activity
```

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet activity
```

## fleet nodes

The fleet's nodes, with versions.

```text
fleet nodes
```

Subcommands: [`update`](#fleet-nodes-update), [`telemetry`](#fleet-nodes-telemetry), [`rm`](#fleet-nodes-rm).

`fleet nodes -h` prints:

```text
Usage: fleet nodes [update|telemetry|rm]

  fleet nodes                               the fleet's nodes, with versions
  fleet nodes update [--node NAME|ID …] [--force]
  fleet nodes rm NAME|ID [--force]          remove a retired machine from the fleet
  fleet nodes telemetry                     each node's OpenTelemetry setting
  fleet nodes telemetry [--node NAME|ID …] --endpoint <url> | --off

update asks the hub to roll the newest release to your nodes, one at a time,
and prints what happened to each. With --node it touches only those nodes
(repeatable; a name or an ID from `fleet nodes`). --force re-applies the current
release to a node that already has it — the escape hatch for a corrupt binary.

rm removes an enrolled node: its stations are unregistered and its credential is
revoked, so the machine cannot reconnect; to rejoin it needs a fresh
`fleet invite` token. A connected node is refused unless --force, which
disconnects it. A provisioned runtime's node is removed with `fleet runtimes rm`.

Only the node-agent restarts; the harnesses it serves keep running. The exit
status is 1 if any node was asked and did not update.

telemetry (admin role required) reads or sets the OTLP endpoint each node-agent
exports traces to, with no SSH. Without flags it lists the setting per node
(offline nodes are shown and do not fail the exit status). --endpoint takes an
http or https URL; --off disables export. A node restarts itself only if its
setting changed. A node too old to know the verb says "unsupported" until
`fleet nodes update`. The exit status is 1 if any node failed, was
unsupported, or (when setting) was offline and so did not apply the change.
```

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet nodes
```

### fleet nodes update

Roll the newest release to every node, or to `--node` ones.

```text
fleet nodes update [--node NAME|ID ...] [--force]
```

The hub updates one node at a time, in name order, waits for each to answer, and skips nodes whose binary comes from an image. Only the node agent restarts; the harnesses it serves keep running. Names are resolved to ids before anything is sent, and an unknown name updates nothing. Waits up to 15 minutes for the whole rollout.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--node NAME\|ID` | string | — | Node name or ID (repeatable). |
| `--force` | bool | `false` | Re-apply the current release. |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

**Exit status:** 0 when every node asked updated. 1 if any did not (the per-node results are printed first). 2 for an unknown `--node` name or a stray argument.

```sh
fleet nodes update
fleet nodes update --node build-01 --node build-02
```

### fleet nodes telemetry

Read or set each node's OpenTelemetry endpoint, with no SSH.

```text
fleet nodes telemetry [--node NAME|ID ...] [--endpoint URL | --off]
```

Without `--endpoint` or `--off`, lists one line per node: name, status, the configured endpoint, the one it is running with when they differ, and the state of its service unit. With one of them, sets it on every node, or only the `--node` ones; a node restarts itself only if its setting changed. A node too old to know the verb reports `unsupported` until `fleet nodes update`. On the node itself this is [`apn telemetry`](/reference/apn/#apn-telemetry).

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--node NAME\|ID` | string | — | Node name or ID; needs `--endpoint` or `--off`. Repeatable. |
| `--endpoint URL` | string | — | OTLP/HTTP endpoint URL (http or https). |
| `--off` | bool | `false` | Disable telemetry export. |

`fleet nodes telemetry -h` prints:

```text
Usage: fleet nodes telemetry [--node NAME|ID …] [--endpoint <url> | --off]

With no flags, lists each node's telemetry setting. With --endpoint <url> (http
or https) or --off, sets it on every node, or only the --node ones. Admin role
required. Exit 1 if any node failed, was unsupported, or (when setting) offline.
```

**Needs:** A workspace admin's token. Anyone else is refused with 403.

**Exit status:** 0 when every node reported (or applied) the setting. 1 if any failed or was unsupported, or — when setting — was offline. 2 for `--endpoint` with `--off`, `--node` alone, or an invalid URL.

```sh
fleet nodes telemetry
fleet nodes telemetry --endpoint https://otel.example.com:4318
fleet nodes telemetry --node build-01 --off
```

### fleet nodes rm

Remove a retired machine from the fleet.

```text
fleet nodes rm NAME|ID [--force]
```

Unregisters every station on the node, the way [`fleet stations unadopt`](#fleet-stations-unadopt) does, and revokes the node's credential: a machine that dials back is refused, and rejoining takes a fresh [`fleet invite`](#fleet-invite) token. Workspace files, agent identities and Matrix rooms are kept. A connected node is refused unless `--force`, which disconnects it. A provisioned runtime's node is refused with the [`fleet runtimes rm`](#fleet-runtimes-rm) that removes both, and a node with a bridge-roster row on one of its stations is refused until [`fleet bridge rm`](#fleet-bridge-rm) removes the row. A name is resolved from `fleet nodes`; anything else is sent as an id, so a node that is not there, or not yours, is the hub's 404.

| Argument | Meaning |
|---|---|
| `NAME|ID` | a node's name or id, from `fleet nodes` |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--force` | bool | `false` | Disconnect and remove a node that is connected. |

`fleet nodes rm -h` prints:

```text
Usage: fleet nodes rm NAME|ID [--force]

Removes an enrolled node from the fleet. Its stations are unregistered (as
`fleet stations unadopt` would), and its credential is revoked, so the machine
cannot reconnect; to rejoin it must be enrolled again with a fresh
`fleet invite` token. Workspace files on the machine are not touched, and the
node-agent keeps running until it is uninstalled there.

A connected node is refused unless --force, which disconnects it. A provisioned
runtime's node is refused: `fleet runtimes rm` removes the runtime and its node.
```

**Needs:** The node's owner. Where the workspace enforces who may grow the fleet, also a workspace admin — the same authority `fleet invite` needs.

**Exit status:** 0 when the node was removed. 1 when the hub refused (the reason is printed; for a connected node, with the `--force` command) or answered 404. 2 without exactly one node.

```sh
fleet nodes rm build-01
fleet nodes rm build-01 --force
```

## fleet invite

Mint the token a machine presents to `apn enroll`.

```text
fleet invite [--label TEXT] [--ttl-minutes N]
```

Creates no node: it authorises one to appear. An unredeemed invitation looks exactly like no invitation in `fleet nodes`. The response carries the one-time token; hand it to [`apn enroll --token`](/reference/apn/#apn-enroll).

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--label TEXT` | string | — | What this token is for, recorded with it. |
| `--ttl-minutes N` | int | `0` | Minutes until it expires (hub default when unset). |

`fleet invite -h` prints:

```text
usage:
  fleet invite [--label TEXT] [--ttl-minutes N]
```

**Needs:** A person's token. When the hub enforces dispatch grants, a workspace admin's.

```sh
fleet invite --label "build runner" --ttl-minutes 30
```

## fleet runtimes

The substrate nodes run on: list, providers, create, start, stop, rm.

```text
fleet runtimes <list|providers|create|start|stop|rm>
```

The hub treats a runtime's state as evidence, not as a request's outcome: `stop` writes `stopping`, and only the provider reporting the container down writes `stopped`. A `stop` that returns cleanly means "asked"; read the state afterwards.

Subcommands: [`list`](#fleet-runtimes-list), [`providers`](#fleet-runtimes-providers), [`create`](#fleet-runtimes-create), [`start`](#fleet-runtimes-start), [`stop`](#fleet-runtimes-stop), [`rm`](#fleet-runtimes-rm).

`fleet runtimes -h` prints:

```text
usage:
  fleet runtimes list
  fleet runtimes providers
  fleet runtimes create --file PATH|-
  fleet runtimes start ID
  fleet runtimes stop ID
  fleet runtimes rm ID
```

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

**Exit status:** As below for each verb; with no verb, prints the usage and exits 2.

```sh
fleet runtimes list
```

### fleet runtimes list

Every runtime.

```text
fleet runtimes list
```

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet runtimes list
```

### fleet runtimes providers

The providers this hub can provision on.

```text
fleet runtimes providers
```

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet runtimes providers
```

### fleet runtimes create

Provision a runtime from a request document.

```text
fleet runtimes create --file PATH|-
```

The request is a JSON document the hub validates; take its shape from `fleet runtimes providers`.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--file PATH\|-` | string | — | Provision request, or - for stdin. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet runtimes create --file runtime.json
```

### fleet runtimes start

Ask a runtime to start.

```text
fleet runtimes start ID
```

| Argument | Meaning |
|---|---|
| `ID` | the runtime's id |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet runtimes start rt_123
```

### fleet runtimes stop

Ask a runtime to stop; its state says when it has.

```text
fleet runtimes stop ID
```

| Argument | Meaning |
|---|---|
| `ID` | the runtime's id |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet runtimes stop rt_123
```

### fleet runtimes rm

Delete a runtime.

```text
fleet runtimes rm ID
```

| Argument | Meaning |
|---|---|
| `ID` | the runtime's id |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet runtimes rm rt_123
```

## fleet stations

Detect, adopt and unadopt stations; grant one push or forge API access.

```text
fleet stations <verb> [flags]
```

Acts on the fleet's shape. For one station's contents — lifecycle, disk, diffs, files — see [`fleet station`](#fleet-station). Every verb here parses the same flags; each lists the ones it reads.

Subcommands: [`detected`](#fleet-stations-detected), [`list`](#fleet-stations-list), [`adopt`](#fleet-stations-adopt), [`unadopt`](#fleet-stations-unadopt), [`git-identity`](#fleet-stations-git-identity), [`grant-push`](#fleet-stations-grant-push), [`revoke-push`](#fleet-stations-revoke-push), [`forge-api`](#fleet-stations-forge-api).

`fleet stations -h` prints:

```text
Usage: fleet stations <verb>

  fleet stations detected --node NODE_ID     what the node reports right now
  fleet stations list --node NODE_ID         adopted stations, with their IDs
  fleet stations adopt --node NODE_ID --key KEY [--key KEY …]
  fleet stations unadopt --station STATION_ID

  fleet stations git-identity --station STATION_ID   what it can push to forge as
  fleet stations grant-push   --station STATION_ID   give it a forge push key
  fleet stations revoke-push  --station STATION_ID   take that key away

  fleet stations forge-api <verb> --station STATION_ID …   forge API access through the
                                                     station's broker (operator only;
                                                     see fleet stations forge-api --help)

A detected station is not an agent until it is adopted. Adopting re-detects on
the node first, so a key that has gone away is not adopted from a stale list.

Push access is granted per station and never by adopting one: most stations
never touch git, and a forge key for every station is an account nobody uses
and a key nobody revokes. The keypair is generated ON THE NODE and the private
half never leaves it — grant-push asks for the public half and registers that.
```

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

**Exit status:** As below for each verb; with no verb, prints the usage and exits 0.

```sh
fleet stations list --node node_123
```

### fleet stations detected

What the node reports right now, adopted or not.

```text
fleet stations detected --node NODE_ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--node NODE_ID` | string | — | Node ID. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet stations detected --node node_123
```

### fleet stations list

Adopted stations on a node, with the ids other verbs need.

```text
fleet stations list --node NODE_ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--node NODE_ID` | string | — | Node ID. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet stations list --node node_123
```

### fleet stations adopt

Make detected stations into agents.

```text
fleet stations adopt --node NODE_ID --key KEY [--key KEY ...]
```

Re-detects on the node first, so a key that has gone away is not adopted from a stale list. Several keys are one reviewed call.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--node NODE_ID` | string | — | Node ID. **Required.** |
| `--key KEY` | string | — | Station key to adopt, as `fleet stations detected` reports it. **Required.** Repeatable. |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet stations adopt --node node_123 --key hermes:default
```

### fleet stations unadopt

Stop treating a station as an agent.

```text
fleet stations unadopt --station STATION_ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station STATION_ID` | string | — | Station ID. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet stations unadopt --station stn_123
```

### fleet stations git-identity

What a station can push to the forge as.

```text
fleet stations git-identity --station STATION_ID
```

Shows the forge account, its key id, and authorName/authorEmail — who the station's commits are by (GIT_AUTHOR_* and GIT_COMMITTER_* in its harness and terminal environment). The author is null for an identity provisioned before authors existed, until its node next connects.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station STATION_ID` | string | — | Station ID. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet stations git-identity --station stn_123
```

### fleet stations grant-push

Give a station a forge push key.

```text
fleet stations grant-push --station STATION_ID
```

The keypair is generated on the node and the private half never leaves it; the hub registers the public half for the station's occupying agent. Push access is never granted by adopting a station. A hub with no forge configured answers 503.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station STATION_ID` | string | — | Station ID. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet stations grant-push --station stn_123
```

### fleet stations revoke-push

Take a station's forge push key away.

```text
fleet stations revoke-push --station STATION_ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station STATION_ID` | string | — | Station ID. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet stations revoke-push --station stn_123
```

### fleet stations forge-api

Give a station's agent scoped forge API access through its broker (operator only).

```text
fleet stations forge-api <verb> --station STATION_ID [flags]
```

The station's broker (stk) holds the credential and injects it into requests the policy allows; the agent never sees it. Every verb but `list` is an operator action: the hub operator seat AND the control pair's reach over the station's agent (the owner alone is refused with 403). Three credential modes: `minted` (the hub mints a scoped token on its configured forge for the occupying agent), `supplied` (an operator-provided token) and `app` (a GitHub App's id, installation id and private key). A supplied or app credential is read from stdin, sealed on this machine to the station's handover key (fetched from the hub once, before anything is created), and only the sealed envelope is sent. There is no flag that takes a credential. Output is the hub's sanitised grant view; it never contains a token. See [Stations](/use/stations/#forge-api-access) for the limits.

Subcommands: [`list`](#fleet-stations-forge-api-list), [`grant`](#fleet-stations-forge-api-grant), [`verify`](#fleet-stations-forge-api-verify), [`rotate`](#fleet-stations-forge-api-rotate), [`secret`](#fleet-stations-forge-api-secret), [`policy`](#fleet-stations-forge-api-policy), [`revoke`](#fleet-stations-forge-api-revoke), [`confirm-revoked`](#fleet-stations-forge-api-confirm-revoked).

`fleet stations forge-api -h` prints:

```text
Usage: fleet stations forge-api <verb> --station STATION_ID [flags]

  list            --station ID                       grants: state, mode, account, isolation
  grant           --station ID --provider P --instance https://… --repo owner/name …
                  [--preset read|issues|pull-requests|maintain|none]
                  [--rule 'allow: METHOD /path']… [--rules-file FILE]
                  [--mode minted|app|supplied] [--expect-login LOGIN] [--allow-graphql]
                  [--acknowledge-same-user]
  verify          --station ID --grant GRANT_ID      re-check the credential on the node
  rotate          --station ID --grant GRANT_ID      minted: a new token, the old one revoked
  secret          --station ID --grant GRANT_ID      re-supply a credential (stdin); add --mode app for an App
  policy          --station ID --grant GRANT_ID --preset P [--rule …]… [--rules-file FILE] [--allow-graphql]
                  [--acknowledge-same-user]
                  replaces the whole policy: omitting --allow-graphql turns GraphQL OFF
  revoke          --station ID --grant GRANT_ID
  confirm-revoked --station ID --grant GRANT_ID      supplied: you revoked it at the provider

Granting an agent forge API access is an OPERATOR action (hub operator seat and the
control pair's reach). An agent must not try to grant itself access.

A supplied or app credential is read from STDIN, never from a flag: a token for
--mode supplied; for --mode app the lines app_id=…, installation_id=… and
private_key=… (the PEM may continue over the following lines). The CLI fetches
the station's handover key and seals the credential to it on this machine; the
hub only ever sees the sealed envelope. A minted grant needs no credential.

A write grant (any preset except read, or an allow rule for a write method) on a
station whose broker runs in same-user mode is refused until the operator passes
--acknowledge-same-user: the agent could then read the broker's store. Today every
station reports same-user. The hub records who acknowledged.
```

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

**Exit status:** 0 on success; 2 when a flag or the stdin credential is refused before any request; 1 when the hub refuses (its status and fixed message are printed, never the request).

```sh
fleet stations forge-api list --station stn_123
```

#### fleet stations forge-api list

A station's forge API grants: state, mode, account, isolation.

```text
fleet stations forge-api list --station STATION_ID [--json]
```

Prints only known fields (id, state, mode, account, isolation, provider, instance, preset, repositories); `--json` prints the same fields as JSON. Readable by the station's owner as well as an operator.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station STATION_ID` | string | — | Station ID. **Required.** |
| `--json` | bool | `false` | List: print the same fields as JSON. |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet stations forge-api list --station stn_123
```

#### fleet stations forge-api grant

Grant a station API access to named repositories on one forge.

```text
fleet stations forge-api grant --station STATION_ID --provider forgejo|github|gitea|bitbucket \
    --instance https://HOST --repo OWNER/NAME [--repo …] [--preset read|issues|pull-requests|maintain|none] \
    [--rule 'allow: METHOD /path']… [--rules-file FILE] [--mode minted|app|supplied] [--expect-login LOGIN] [--allow-graphql] \
    [--acknowledge-same-user]
```

Refused before any request: no `--repo`, an `--instance` that is not https, an unknown provider, preset or mode, a malformed `--rule`, or `--mode supplied|app` without `--expect-login` (for an app, its slug). `--rule` is `allow: METHOD /path` or `deny: METHOD /path`; a rule with a `when` condition goes in `--rules-file`, a JSON array of `{allow|deny, when}` objects. `minted` (the default) sends one request. `supplied` reads one token from stdin; `app` reads `app_id=…`, `installation_id=…` and `private_key=…` lines (the PEM may continue over the following lines). For those the CLI fetches the station's key, seals, creates the grant, then posts the envelope; if that last step fails, re-send with `secret`. What the hub accepts today: Forgejo `minted` (the hub's configured forge only) and `supplied`; GitHub `app` and `supplied`. Gitea and Bitbucket are refused until their adapters exist. A write grant (any preset except `read`, or an allow rule for a write method) on a station whose broker runs in same-user mode (today: every station) is refused (409 `same-user-acknowledgement-required`) unless the operator passes `--acknowledge-same-user`; the hub records who acknowledged. Agents must never pass it.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station STATION_ID` | string | — | Station ID. **Required.** |
| `--provider PROVIDER` | string | — | Forgejo, github, gitea or bitbucket. **Required.** |
| `--instance URL` | string | — | The forge's https origin. **Required.** |
| `--repo OWNER/NAME` | string | — | Owner/name (repeatable). **Required.** |
| `--preset PRESET` | string | read | Read, issues, pull-requests, maintain or none. |
| `--rule RULE` | string | — | 'allow: METHOD /path' or 'deny: METHOD /path' (repeatable). |
| `--rules-file FILE` | string | — | A JSON array of rules ({allow\|deny, when}), added after `--rule`. |
| `--mode MODE` | string | `minted` | Minted, app or supplied. |
| `--expect-login LOGIN` | string | — | The account the credential must belong to (app: the App's slug). |
| `--allow-graphql` | bool | `false` | Let the station use the GraphQL endpoint. |
| `--acknowledge-same-user` | bool | `false` | Operator only: accept a write grant in same-user mode. |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet stations forge-api grant --station stn_123 --provider forgejo --instance https://forge.example \
    --repo org/repo --preset issues
pbpaste | fleet stations forge-api grant --station stn_123 --provider github --instance https://github.com \
    --repo org/repo --mode supplied --expect-login octo-bot
```

#### fleet stations forge-api verify

Re-check a grant's credential on the node.

```text
fleet stations forge-api verify --station STATION_ID --grant GRANT_ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station STATION_ID` | string | — | Station ID. **Required.** |
| `--grant GRANT_ID` | string | — | Grant ID, as `fleet stations forge-api list` shows it. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet stations forge-api verify --station stn_123 --grant fag_123
```

#### fleet stations forge-api rotate

Mint a minted grant a new token; the previous one is revoked.

```text
fleet stations forge-api rotate --station STATION_ID --grant GRANT_ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station STATION_ID` | string | — | Station ID. **Required.** |
| `--grant GRANT_ID` | string | — | Grant ID, as `fleet stations forge-api list` shows it. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet stations forge-api rotate --station stn_123 --grant fag_123
```

#### fleet stations forge-api secret

Re-supply a supplied or app grant's credential from stdin, sealed.

```text
fleet stations forge-api secret --station STATION_ID --grant GRANT_ID [--mode app]
```

Reads a token from stdin, or with `--mode app` the App's three field lines; fetches the station's key once, seals, and posts only the envelope.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station STATION_ID` | string | — | Station ID. **Required.** |
| `--grant GRANT_ID` | string | — | Grant ID, as `fleet stations forge-api list` shows it. **Required.** |
| `--mode MODE` | string | `minted` | App to read an App's fields instead of a token. |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
pbpaste | fleet stations forge-api secret --station stn_123 --grant fag_123
```

#### fleet stations forge-api policy

Replace a grant's preset, rules and GraphQL setting.

```text
fleet stations forge-api policy --station STATION_ID --grant GRANT_ID --preset PRESET [--rule RULE]… [--rules-file FILE] [--allow-graphql] [--acknowledge-same-user]
```

Replaces, not merges: rules not given are removed, and GraphQL is off unless `--allow-graphql` is given. Moving a same-user grant to a write policy needs `--acknowledge-same-user` (operator only).

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station STATION_ID` | string | — | Station ID. **Required.** |
| `--grant GRANT_ID` | string | — | Grant ID, as `fleet stations forge-api list` shows it. **Required.** |
| `--preset PRESET` | string | — | Read, issues, pull-requests, maintain or none. **Required.** |
| `--rule RULE` | string | — | 'allow: METHOD /path' or 'deny: METHOD /path' (repeatable). |
| `--rules-file FILE` | string | — | A JSON array of rules ({allow\|deny, when}), added after `--rule`. |
| `--allow-graphql` | bool | `false` | Let the station use the GraphQL endpoint. |
| `--acknowledge-same-user` | bool | `false` | Operator only: accept a write policy in same-user mode. |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet stations forge-api policy --station stn_123 --grant fag_123 --preset issues --rule 'deny: DELETE /repos/**'
```

#### fleet stations forge-api revoke

Remove a grant from the station (and, when minted, revoke the token at the forge).

```text
fleet stations forge-api revoke --station STATION_ID --grant GRANT_ID
```

agentpod cannot revoke a supplied token at its provider: revoke it there, then run `confirm-revoked`.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station STATION_ID` | string | — | Station ID. **Required.** |
| `--grant GRANT_ID` | string | — | Grant ID, as `fleet stations forge-api list` shows it. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet stations forge-api revoke --station stn_123 --grant fag_123
```

#### fleet stations forge-api confirm-revoked

Record that you revoked a supplied credential at its provider.

```text
fleet stations forge-api confirm-revoked --station STATION_ID --grant GRANT_ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station STATION_ID` | string | — | Station ID. **Required.** |
| `--grant GRANT_ID` | string | — | Grant ID, as `fleet stations forge-api list` shows it. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet stations forge-api confirm-revoked --station stn_123 --grant fag_123
```

## fleet station

One station: lifecycle, cleanup, changeset, files.

```text
fleet station <lifecycle|cleanup|changeset|fs> ...
```

The same operations as the console's panels, each gated on a capability the station declares — see [What you can do to a station](/use/panels/). Every verb is a round trip to the node through the hub, so an offline node answers 409. Nothing is retried: whether a write that may have landed should be repeated is the caller's decision.

Subcommands: [`lifecycle`](#fleet-station-lifecycle), [`cleanup`](#fleet-station-cleanup), [`changeset`](#fleet-station-changeset), [`fs`](#fleet-station-fs).

`fleet station -h` prints:

```text
usage:
  fleet station lifecycle --station ID --action start|stop|restart
  fleet station cleanup plan --station ID
  fleet station cleanup apply --station ID --path P [--path P …]
  fleet station changeset status --station ID [--base REF]
  fleet station changeset diff --station ID --side uncommitted|committed [--path P] [--base REF]
  fleet station fs write  --station ID --path P --from FILE|- [--base64] [--backup]
  fleet station fs mkdir  --station ID --path P
  fleet station fs move   --station ID --from P --to P
  fleet station fs delete --station ID --path P [--recursive]
```

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

**Exit status:** As below for each verb; with no verb, prints the usage and exits 2.

```sh
fleet station lifecycle --station stn_123 --action restart
```

### fleet station lifecycle

Start, stop or restart a station's harness.

```text
fleet station lifecycle --station ID --action start|stop|restart
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--action start\|stop\|restart` | string | — | Start, stop or restart. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet station lifecycle --station stn_123 --action restart
```

### fleet station cleanup

Find and reclaim disk a station no longer needs.

```text
fleet station cleanup <plan|apply> --station ID ...
```

Subcommands: [`plan`](#fleet-station-cleanup-plan), [`apply`](#fleet-station-cleanup-apply).

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet station cleanup plan --station stn_123
```

#### fleet station cleanup plan

List what could be reclaimed, and how much.

```text
fleet station cleanup plan --station ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet station cleanup plan --station stn_123
```

#### fleet station cleanup apply

Reclaim the named paths.

```text
fleet station cleanup apply --station ID --path P [--path P ...]
```

At least one `--path` is required: an empty apply is far more likely a shell glob that matched nothing than a deliberate no-op.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--path P` | string | — | A path to reclaim (repeatable). **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet station cleanup apply --station stn_123 --path .cache/pip
```

### fleet station changeset

What the agent changed in the station's git checkout.

```text
fleet station changeset <status|diff> --station ID ...
```

Subcommands: [`status`](#fleet-station-changeset-status), [`diff`](#fleet-station-changeset-diff).

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet station changeset status --station stn_123
```

#### fleet station changeset status

Changed files, committed and uncommitted.

```text
fleet station changeset status --station ID [--base REF]
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--base REF` | string | — | Ref to compare against. |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet station changeset status --station stn_123 --base origin/main
```

#### fleet station changeset diff

The diff itself, one side at a time.

```text
fleet station changeset diff --station ID --side uncommitted|committed [--path P] [--base REF]
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--side uncommitted\|committed` | string | — | Uncommitted or committed. **Required.** |
| `--path P` | string | — | Limit the diff to one path. |
| `--base REF` | string | — | Ref to compare against. |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet station changeset diff --station stn_123 --side uncommitted --path README.md
```

### fleet station fs

Write, create, move and delete files in a station.

```text
fleet station fs <write|mkdir|move|delete> --station ID ...
```

Subcommands: [`write`](#fleet-station-fs-write), [`mkdir`](#fleet-station-fs-mkdir), [`move`](#fleet-station-fs-move), [`delete`](#fleet-station-fs-delete).

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet station fs mkdir --station stn_123 --path notes
```

#### fleet station fs write

Write a local file (or stdin) to a path in the station.

```text
fleet station fs write --station ID --path P --from FILE|- [--base64] [--backup]
```

Sent as UTF-8 by default. A file that is not valid UTF-8 is refused rather than corrupted; send it with `--base64`.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--path P` | string | — | Path on the station. **Required.** |
| `--from FILE\|-` | string | — | Local file to send, or - for stdin. **Required.** |
| `--base64` | bool | `false` | Send the file as base64 rather than utf8. |
| `--backup` | bool | `false` | Keep a backup of what was overwritten. |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet station fs write --station stn_123 --path notes/todo.md --from todo.md
echo hello | fleet station fs write --station stn_123 --path hello.txt --from -
```

#### fleet station fs mkdir

Create a directory.

```text
fleet station fs mkdir --station ID --path P
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--path P` | string | — | Path on the station. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet station fs mkdir --station stn_123 --path notes
```

#### fleet station fs move

Move or rename a path.

```text
fleet station fs move --station ID --from P --to P
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--from P` | string | — | Source path on the station. **Required.** |
| `--to P` | string | — | Destination path (move). **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet station fs move --station stn_123 --from draft.md --to final.md
```

#### fleet station fs delete

Delete a file, or a directory with `--recursive`.

```text
fleet station fs delete --station ID --path P [--recursive]
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--path P` | string | — | Path on the station. **Required.** |
| `--recursive` | bool | `false` | Delete a directory and its contents. |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet station fs delete --station stn_123 --path scratch --recursive
```

## fleet staff

Put an agent in a station, or take it out.

```text
fleet staff <options|create|assign|unassign>
```

Start with `options`: it says which harnesses, models and profiles this hub accepts, and every other verb here fails on a value it did not get from there.

Subcommands: [`options`](#fleet-staff-options), [`create`](#fleet-staff-create), [`assign`](#fleet-staff-assign), [`unassign`](#fleet-staff-unassign).

`fleet staff -h` prints:

```text
usage:
  fleet staff options
  fleet staff create --file PATH|-
  fleet staff assign --station ID --file PATH|-
  fleet staff unassign --station ID
```

**Needs:** A workspace admin's token. Anyone else is refused with 403.

**Exit status:** As below for each verb; with no verb, prints the usage and exits 2.

```sh
fleet staff options
```

### fleet staff options

The harnesses, models and profiles this hub accepts.

```text
fleet staff options
```

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet staff options
```

### fleet staff create

Create an agent from a definition document.

```text
fleet staff create --file PATH|-
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--file PATH\|-` | string | — | Agent definition, or - for stdin. **Required.** |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet staff create --file agent.json
```

### fleet staff assign

Put an agent in a station.

```text
fleet staff assign --station ID --file PATH|-
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--file PATH\|-` | string | — | Assignment document, or - for stdin. **Required.** |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet staff assign --station stn_123 --file assignment.json
```

### fleet staff unassign

Take the agent out of a station.

```text
fleet staff unassign --station ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet staff unassign --station stn_123
```

## fleet config

Declare what a harness setting should be, and see what it is.

```text
fleet config <verb> ...
```

`set` records a declaration and writes nothing to a station; `plan`, `inspect` and `apply` are the reviewed trio that writes. See [Declared harness settings](/use/config/).

Subcommands: [`settings`](#fleet-config-settings), [`show`](#fleet-config-show), [`set`](#fleet-config-set), [`unset`](#fleet-config-unset), [`drift`](#fleet-config-drift), [`opt-out`](#fleet-config-opt-out), [`opt-in`](#fleet-config-opt-in), [`plan`](#fleet-config-plan), [`inspect`](#fleet-config-inspect), [`apply`](#fleet-config-apply).

`fleet config -h` prints:

```text
usage:
  fleet config settings                                         every setting the fleet can declare
  fleet config show   [--node ID]                               the declarations themselves, as stored
  fleet config show   --station ID                              one station: declared vs observed, with state
  fleet config set    SETTING_ID --value V [--value V ...] [--station ID | --node ID]
  fleet config set    SETTING_ID --json  JSON          [--station ID | --node ID]
  fleet config unset  SETTING_ID [--station ID | --node ID]
  fleet config drift                                            every station whose value differs
  fleet config opt-out SETTING_ID [--station KEY | --node ID] [--reason TEXT]
  fleet config opt-in  SETTING_ID [--station KEY | --node ID]
  fleet config opt-out SETTING_ID [--station KEY | --node ID] --clear
  fleet config opt-out                                          what is exempt, and where
  fleet config plan    --station ID [--setting SETTING_ID]      narrow the plan to one setting
  fleet config inspect --station ID --operation ID              a plan already made, as it was reviewed
  fleet config apply   --station ID --operation ID --plan-digest SHA256

`set` records a DECLARATION; it does not write to a station. `apply` is the
verb that writes, and it refuses to run without --plan-digest: that digest
must be the one `plan` printed for this operation, so a human reviewed the
exact edit being written rather than whatever the current plan happens to
be by the time apply runs.

Only `show --station` and `drift` compare anything. Without --station, `show`
returns the declaration rows and contacts no station: no observed value, no
state. A fleet- or node-level declaration is one row that may apply to many
stations, so comparing it means naming which station you mean.

--station is accepted for any setting. A setting whose registered scope is
not `profile` is NOT refused here; it is stored, and reported `out-of-scope`
when the declaration is read back.

A single --value is always declared as a STRING. A setting whose value is a
list — every `additive-only` setting is one, a command allowlist being the
first — is declared either by repeating --value once per entry:

  fleet config set hermes.approvals.command_allowlist \
      --value "git status" --value "ls"

or with --json, which takes the value exactly as JSON and is the way to
declare a ONE-entry list, a number or a boolean:

  fleet config set hermes.approvals.command_allowlist --json '["git status"]'
  fleet config set hermes.approvals.timeout --json 900

--value and --json are mutually exclusive, and `set` needs one of them: a
declaration with no value is not a declaration. A list-valued setting given
a single --value is stored as the string it is, and every later plan for that
station is refused SHAPE_UNEXPECTED by the node, so the shape matters here
rather than at write time.

`opt-out` stops this system writing a setting; it does not change what is already in the file.
An exemption is not an undo — a station that was already drifted, or
already carries a value written before the exemption existed, stays
exactly as it is.

`opt-in` is not the same as `--clear`. `opt-in` records "this station is
NOT exempt", which overrides a node-level exemption for that one station.
`--clear` forgets the exemption row entirely, so the station falls back to
whatever the node says — if the node is exempt, the station is exempt
again too. Use `opt-in` to pin a station in despite its node; use --clear
to stop having an opinion at the station level at all.

A station-level row always beats a node-level one — `opt-in` at the
station overrides `opt-out` at the node, never the other way around.

--station names a station by its stationKey, not its row id: a stationKey
survives unadopt and re-adopt, so an exemption recorded against it still
applies after the station is re-adopted, which a row id would not.
```

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

**Exit status:** As below for each verb; with no verb, prints the usage and exits 2.

```sh
fleet config settings
```

### fleet config settings

Every setting the fleet can declare.

```text
fleet config settings
```

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet config settings
```

### fleet config show

The declarations as stored, or one station's declared-against-observed.

```text
fleet config show [--node ID]
fleet config show --station ID
```

Only `--station` contacts a station and reports observed values and state; without it this returns the declaration rows.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. |
| `--node ID` | string | — | Node ID. |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet config show --station stn_123
```

### fleet config set

Declare a setting's value, fleet-wide or for a node or station.

```text
fleet config set SETTING_ID --value V [--value V ...] [--station ID | --node ID]
fleet config set SETTING_ID --json JSON [--station ID | --node ID]
```

One `--value` declares a string; several declare a list of strings, in order. `--json` takes any JSON value, and is the only way to declare a one-entry list, a number or a boolean. Exactly one of them is required. With neither scope flag the declaration is fleet-wide.

| Argument | Meaning |
|---|---|
| `SETTING_ID` | a setting from `fleet config settings` |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--value V` | string | — | The declared value; repeat for a list. |
| `--json JSON` | string | — | The declared value, exactly as JSON. |
| `--station ID` | string | — | Station ID. |
| `--node ID` | string | — | Node ID. |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet config set hermes.approvals.command_allowlist --value "git status" --value ls
fleet config set hermes.approvals.timeout --json 900 --node node_123
```

### fleet config unset

Remove a declaration at one level.

```text
fleet config unset SETTING_ID [--station ID | --node ID]
```

| Argument | Meaning |
|---|---|
| `SETTING_ID` | the declared setting |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. |
| `--node ID` | string | — | Node ID. |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet config unset hermes.approvals.timeout --node node_123
```

### fleet config drift

Every station whose value differs from its declaration.

```text
fleet config drift
```

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet config drift
```

### fleet config opt-out

Exempt a station or node from a setting, or list exemptions.

```text
fleet config opt-out [--station KEY | --node ID]
fleet config opt-out SETTING_ID (--station KEY | --node ID) [--reason TEXT]
fleet config opt-out SETTING_ID (--station KEY | --node ID) --clear
```

Without a SETTING_ID, lists what is exempt and where. With one, records an exemption (exactly one of `--station` or `--node`); `--clear` forgets the row instead, so the station falls back to its node. An exemption stops this system writing the setting; it does not change what is already in the file.

| Argument | Meaning |
|---|---|
| `SETTING_ID` | the setting to exempt; omit it to list |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station KEY` | string | — | Station key (survives unadopt/re-adopt; not a row id). |
| `--node ID` | string | — | Node ID. |
| `--reason TEXT` | string | — | Why this station or node is exempt. |
| `--clear` | bool | `false` | Forget the exemption row instead of recording one; the station then falls back to the node level. |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet config opt-out hermes.approvals.timeout --station hermes:default --reason "tuned by hand"
```

### fleet config opt-in

Record that a station or node is not exempt, overriding its node.

```text
fleet config opt-in SETTING_ID (--station KEY | --node ID)
```

Not the same as `opt-out --clear`: this pins a station in despite a node-level exemption; a station-level row always beats a node-level one.

| Argument | Meaning |
|---|---|
| `SETTING_ID` | the setting |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station KEY` | string | — | Station key (survives unadopt/re-adopt; not a row id). |
| `--node ID` | string | — | Node ID. |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet config opt-in hermes.approvals.timeout --station hermes:default
```

### fleet config plan

Derive the edit that would make a station match its declarations.

```text
fleet config plan --station ID [--setting SETTING_ID]
```

Prints the plan with its operation id and digest. Without `--setting` it plans every setting declared for the station at any level.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--setting SETTING_ID` | string | — | Narrow the plan to one setting. |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

**Exit status:** As above; also 1 when nothing is declared for the station.

```sh
fleet config plan --station stn_123
```

### fleet config inspect

A plan already made, exactly as it was reviewed.

```text
fleet config inspect --station ID --operation ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--operation ID` | string | — | Operation ID. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet config inspect --station stn_123 --operation op_123
```

### fleet config apply

Write a reviewed plan to the station.

```text
fleet config apply --station ID --operation ID --plan-digest SHA256
```

Refuses to run without the digest `plan` printed, so what is written is exactly what a person reviewed, never a plan re-derived at apply time.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--operation ID` | string | — | Operation ID. **Required.** |
| `--plan-digest SHA256` | string | — | Reviewed plan digest. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet config apply --station stn_123 --operation op_123 --plan-digest 3f2a…
```

## fleet mcp-proxy

Which stations each node's loopback MCP proxy serves, and their secrets.

```text
fleet mcp-proxy <list|enable|disable|rotate> ...
```

The proxy gives a station's harness sessions the hub's and SuperLibrary's MCP tools as the station's own agent, through a loopback URL and a per-station secret that never leave the node. A change is written to the node's config (`mcpProxy.stations`) and applied without a restart; every change and rotation leaves an audit row per station. The hub records what was **declared** here; `list` compares it with what each node **serves**. With nothing declared, whatever the node's config says stands, so a hand-edited config needs no migration. Needs a node at v0.1.96 or later; an older one answers `unknown`. The node side is [`apn mcp-proxy`](/reference/apn/#apn-mcp-proxy).

Subcommands: [`list`](#fleet-mcp-proxy-list), [`enable`](#fleet-mcp-proxy-enable), [`disable`](#fleet-mcp-proxy-disable), [`rotate`](#fleet-mcp-proxy-rotate).

`fleet mcp-proxy -h` prints:

```text
usage:
  fleet mcp-proxy list [--node ID]                            every station: declared, served, state
  fleet mcp-proxy enable STATION_ID...                        serve these stations
  fleet mcp-proxy enable --all-eligible [--node ID]           serve every station whose harness can use it
  fleet mcp-proxy disable STATION_ID...                       stop serving these stations
  fleet mcp-proxy rotate STATION_ID... | --node ID            new secrets; sessions holding old ones are refused

The node's loopback MCP proxy gives a station's harness sessions the hub's and
SuperLibrary's MCP tools, as the station's own agent. Only Hermes, Claude Code,
Codex, opencode, Muse and Kilo stations can use it: OpenClaw's and Pi's ACP adapters take
no HTTP MCP servers in session/new, and enabling one is refused.

A change is written to the node's config and applied without a restart, and
leaves an audit row per station. A state of "drifted" means what was declared
here and what the node serves disagree — re-run enable or disable to settle it.
Secrets never leave the node.
```

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

**Exit status:** As below for each verb; with no verb, prints the usage and exits 2.

```sh
fleet mcp-proxy list
```

### fleet mcp-proxy list

Every station: eligible, declared, served, and its state.

```text
fleet mcp-proxy list [--node ID]
```

`state` is `on` or `off`; `drifted` when the declaration and the node disagree (a hand edit, a reset config); `ineffective` when a station is served but its harness takes no HTTP MCP servers; `unknown` when the node could not be asked. `unadoptedStations` are ids the node's config names that are not adopted stations of that node. `drifted` at the top counts all three kinds.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--node ID` | string | — | Only this node. |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet mcp-proxy list --node node_123
```

### fleet mcp-proxy enable

Serve the named stations, or every eligible one.

```text
fleet mcp-proxy enable STATION_ID...
fleet mcp-proxy enable --all-eligible [--node ID]
```

Only Hermes, Claude Code, Codex, opencode, Muse and Kilo stations are eligible. Naming an OpenClaw or Pi station refuses the whole request (422) and changes nothing: their ACP adapters take no HTTP MCP servers in `session/new`. `--all-eligible` skips them and lists them under `skipped`. A station already served keeps its secret, so its open sessions keep working.

| Argument | Meaning |
|---|---|
| `STATION_ID` | a station id from `fleet stations`; several may be named |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--all-eligible` | bool | `false` | Every adopted station whose harness takes HTTP MCP servers (Hermes, Claude Code, Codex, opencode, Muse, Kilo). |
| `--node ID` | string | — | With `--all-eligible`: only this node's stations. |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

**Exit status:** 0 when every station is served; 1 otherwise — 404 an unknown station, 422 an ineligible one, 409 a node offline or too old, 502 a node that failed.

```sh
fleet mcp-proxy enable stn_123 stn_456
fleet mcp-proxy enable --all-eligible
```

### fleet mcp-proxy disable

Stop serving the named stations.

```text
fleet mcp-proxy disable STATION_ID...
```

Applied at once: the station's next proxied request is refused, and its next session gets no proxied servers.

| Argument | Meaning |
|---|---|
| `STATION_ID` | a station id; several may be named |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

**Exit status:** As `enable`.

```sh
fleet mcp-proxy disable stn_123
```

### fleet mcp-proxy rotate

New secrets for the named stations, or every station a node serves.

```text
fleet mcp-proxy rotate STATION_ID...
fleet mcp-proxy rotate --node ID
```

Secrets otherwise persist across node restarts, so a session kept open across one keeps working. Rotate when that is not wanted: a session holding an old secret is refused (401) from its next request, and new sessions get the new one. The secrets are never sent to the hub.

| Argument | Meaning |
|---|---|
| `STATION_ID` | a served station's id; several may be named |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--node ID` | string | — | Every station this node's proxy serves. |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

**Exit status:** As `enable`; 409 also when the node's proxy does not serve a named station.

```sh
fleet mcp-proxy rotate stn_123
fleet mcp-proxy rotate --node node_123
```

## fleet skills

Skill artifacts, releases, cohorts, canaries and placement.

```text
fleet skills <verb> ...
```

Every mutation prints the hub's reviewed record; read it before the matching apply. No plan here ever turns into an implicit apply. The workflow is on [Managed skills](/use/skills/).

Subcommands: [`artifacts`](#fleet-skills-artifacts), [`artifact`](#fleet-skills-artifact), [`releases`](#fleet-skills-releases), [`cohorts`](#fleet-skills-cohorts), [`upload`](#fleet-skills-upload), [`release`](#fleet-skills-release), [`cohort`](#fleet-skills-cohort), [`canary`](#fleet-skills-canary), [`station`](#fleet-skills-station), [`native`](#fleet-skills-native).

`fleet skills -h` prints:

```text
Usage: fleet skills <verb>

  fleet skills artifacts
  fleet skills artifact delete --id ARTIFACT_ID
  fleet skills releases
  fleet skills cohorts
  fleet skills upload --harness H --profile P ARCHIVE.tgz
  fleet skills release import RELEASE.json
  fleet skills cohort create --release ID --digest SHA256 --station ID
  fleet skills canary plan --cohort ID --release ID --digest SHA256 --station ID
  fleet skills canary inspect --cohort ID --release ID --digest SHA256 --station ID --operation ID
  fleet skills canary apply --cohort ID --release ID --digest SHA256 --station ID --operation ID --plan-digest SHA256
  fleet skills station plan --station ID --artifact ARTIFACT_ID
  fleet skills station verify --station ID --profile PROFILE
  fleet skills station rollback-plan --station ID --profile PROFILE
  fleet skills station inspect --station ID --operation ID
  fleet skills station apply --station ID --operation ID --plan-digest SHA256
  fleet skills native plan --station ID --profile PROFILE --action activate|deactivate|rollback
  fleet skills native inspect --station ID --operation ID
  fleet skills native apply --station ID --operation ID --plan-digest SHA256
  fleet skills native verify --station ID --profile PROFILE

Every mutation returns the hub's reviewed record. Read that response before an
apply command; this CLI never turns a plan into an implicit apply.
```

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

**Exit status:** As below for each verb; with no verb, prints the usage and exits 0.

```sh
fleet skills artifacts
```

### fleet skills artifacts

Uploaded skill archives.

```text
fleet skills artifacts
```

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills artifacts
```

### fleet skills artifact

Act on one uploaded artifact.

```text
fleet skills artifact delete --id ARTIFACT_ID
```

Subcommands: [`delete`](#fleet-skills-artifact-delete).

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills artifact delete --id art_123
```

#### fleet skills artifact delete

Delete an uploaded artifact.

```text
fleet skills artifact delete --id ARTIFACT_ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--id ARTIFACT_ID` | string | — | Artifact ID. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills artifact delete --id art_123
```

### fleet skills releases

Imported catalog releases.

```text
fleet skills releases
```

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills releases
```

### fleet skills cohorts

Canary cohorts.

```text
fleet skills cohorts
```

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills cohorts
```

### fleet skills upload

Upload a skill archive for one harness and profile.

```text
fleet skills upload --harness H --profile P ARCHIVE.tgz
```

| Argument | Meaning |
|---|---|
| `ARCHIVE.tgz` | the gzipped skill archive |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--harness H` | string | — | Target harness. **Required.** |
| `--profile P` | string | — | Skill profile. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills upload --harness hermes --profile default skills-hermes.tgz
```

### fleet skills release

Import a release record.

```text
fleet skills release import RELEASE.json
```

Subcommands: [`import`](#fleet-skills-release-import).

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills release import release.json
```

#### fleet skills release import

Import a six-harness release, pinning each archive to an uploaded artifact.

```text
fleet skills release import RELEASE.json
```

Every archive the record names must already be uploaded, matched by harness, profile and SHA-256; a missing one stops the import before anything is sent.

| Argument | Meaning |
|---|---|
| `RELEASE.json` | a complete release record covering all six harnesses |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills release import release.json
```

### fleet skills cohort

Create a canary cohort.

```text
fleet skills cohort create --release ID --digest SHA256 --station ID
```

Subcommands: [`create`](#fleet-skills-cohort-create).

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills cohort create --release rel_123 --digest 3f2a… --station stn_123
```

#### fleet skills cohort create

Create a cohort of one canary station for a release.

```text
fleet skills cohort create --release ID --digest SHA256 --station ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--release ID` | string | — | Release ID. **Required.** |
| `--digest SHA256` | string | — | Release digest. **Required.** |
| `--station ID` | string | — | Canary station ID. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills cohort create --release rel_123 --digest 3f2a… --station stn_123
```

### fleet skills canary

Plan, inspect and apply a release on a cohort's canary.

```text
fleet skills canary <plan|inspect|apply> --cohort ID --release ID --digest SHA256 --station ID ...
```

Subcommands: [`plan`](#fleet-skills-canary-plan), [`inspect`](#fleet-skills-canary-inspect), [`apply`](#fleet-skills-canary-apply).

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills canary plan --cohort coh_123 --release rel_123 --digest 3f2a… --station stn_123
```

#### fleet skills canary plan

Plan the canary install.

```text
fleet skills canary plan --cohort ID --release ID --digest SHA256 --station ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--cohort ID` | string | — | Cohort ID. **Required.** |
| `--release ID` | string | — | Release ID. **Required.** |
| `--digest SHA256` | string | — | Release digest. **Required.** |
| `--station ID` | string | — | Station ID. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills canary plan --cohort coh_123 --release rel_123 --digest 3f2a… --station stn_123
```

#### fleet skills canary inspect

Read a canary operation.

```text
fleet skills canary inspect --cohort ID --release ID --digest SHA256 --station ID --operation ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--cohort ID` | string | — | Cohort ID. **Required.** |
| `--release ID` | string | — | Release ID. **Required.** |
| `--digest SHA256` | string | — | Release digest. **Required.** |
| `--station ID` | string | — | Station ID. **Required.** |
| `--operation ID` | string | — | Operation ID. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills canary inspect --cohort coh_123 --release rel_123 --digest 3f2a… --station stn_123 --operation op_123
```

#### fleet skills canary apply

Apply the reviewed canary plan.

```text
fleet skills canary apply --cohort ID --release ID --digest SHA256 --station ID --operation ID --plan-digest SHA256
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--cohort ID` | string | — | Cohort ID. **Required.** |
| `--release ID` | string | — | Release ID. **Required.** |
| `--digest SHA256` | string | — | Release digest. **Required.** |
| `--station ID` | string | — | Station ID. **Required.** |
| `--operation ID` | string | — | Operation ID. **Required.** |
| `--plan-digest SHA256` | string | — | Reviewed plan digest. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills canary apply --cohort coh_123 --release rel_123 --digest 3f2a… --station stn_123 --operation op_123 --plan-digest 9c1e…
```

### fleet skills station

Managed skill installs on one station.

```text
fleet skills station <plan|verify|rollback-plan|inspect|apply> --station ID ...
```

Subcommands: [`plan`](#fleet-skills-station-plan), [`verify`](#fleet-skills-station-verify), [`rollback-plan`](#fleet-skills-station-rollback-plan), [`inspect`](#fleet-skills-station-inspect), [`apply`](#fleet-skills-station-apply).

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills station verify --station stn_123 --profile default
```

#### fleet skills station plan

Plan installing an uploaded artifact on a station.

```text
fleet skills station plan --station ID --artifact ARTIFACT_ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--artifact ARTIFACT_ID` | string | — | Uploaded artifact ID. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills station plan --station stn_123 --artifact art_123
```

#### fleet skills station verify

Check a profile's installed skills against the record.

```text
fleet skills station verify --station ID --profile PROFILE
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--profile PROFILE` | string | — | Profile. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills station verify --station stn_123 --profile default
```

#### fleet skills station rollback-plan

Plan rolling a profile back to its previous install.

```text
fleet skills station rollback-plan --station ID --profile PROFILE
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--profile PROFILE` | string | — | Profile. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills station rollback-plan --station stn_123 --profile default
```

#### fleet skills station inspect

Read a station skill operation.

```text
fleet skills station inspect --station ID --operation ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--operation ID` | string | — | Operation ID. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills station inspect --station stn_123 --operation op_123
```

#### fleet skills station apply

Apply a reviewed station skill plan.

```text
fleet skills station apply --station ID --operation ID --plan-digest SHA256
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--operation ID` | string | — | Operation ID. **Required.** |
| `--plan-digest SHA256` | string | — | Reviewed plan digest. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills station apply --station stn_123 --operation op_123 --plan-digest 9c1e…
```

### fleet skills native

Native placement: skills in the harness's own skill directory.

```text
fleet skills native <plan|inspect|apply|verify> --station ID ...
```

Refused unless the node's operator enabled it with [`apn native-skills enable`](/reference/apn/#apn-native-skills-enable).

Subcommands: [`plan`](#fleet-skills-native-plan), [`inspect`](#fleet-skills-native-inspect), [`apply`](#fleet-skills-native-apply), [`verify`](#fleet-skills-native-verify).

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills native verify --station stn_123 --profile default
```

#### fleet skills native plan

Plan activating, deactivating or rolling back native placement.

```text
fleet skills native plan --station ID --profile PROFILE --action activate|deactivate|rollback
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--profile PROFILE` | string | — | Profile. **Required.** |
| `--action activate\|deactivate\|rollback` | string | — | Native placement action. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills native plan --station stn_123 --profile default --action activate
```

#### fleet skills native inspect

Read a native placement operation.

```text
fleet skills native inspect --station ID --operation ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--operation ID` | string | — | Operation ID. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills native inspect --station stn_123 --operation op_123
```

#### fleet skills native apply

Apply a reviewed native placement plan.

```text
fleet skills native apply --station ID --operation ID --plan-digest SHA256
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--operation ID` | string | — | Operation ID. **Required.** |
| `--plan-digest SHA256` | string | — | Reviewed plan digest. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills native apply --station stn_123 --operation op_123 --plan-digest 9c1e…
```

#### fleet skills native verify

Check a profile's natively placed skills.

```text
fleet skills native verify --station ID --profile PROFILE
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--profile PROFILE` | string | — | Profile. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet skills native verify --station stn_123 --profile default
```

## fleet plugins

Review and apply harness plugin changes on a station.

```text
fleet plugins <plan|show|inspect|apply|history|inventory> --station ID ...
```

The node plans, you read the plan, and `apply` sends only the digest you reviewed. Nothing here restarts a station. Refused unless the node's operator enabled it with [`apn plugin-management enable`](/reference/apn/#apn-plugin-management-enable).

Subcommands: [`plan`](#fleet-plugins-plan), [`show`](#fleet-plugins-show), [`inspect`](#fleet-plugins-inspect), [`apply`](#fleet-plugins-apply), [`history`](#fleet-plugins-history), [`inventory`](#fleet-plugins-inventory).

`fleet plugins -h` prints:

```text
usage:
  fleet plugins plan --station ID --action enable|disable
  fleet plugins show --station ID --operation ID
  fleet plugins inspect --station ID --operation ID
  fleet plugins apply --station ID --operation ID --plan-digest SHA256
  fleet plugins history --station ID
  fleet plugins inventory --station ID
```

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

**Exit status:** As below for each verb; with no verb, prints the usage and exits 2.

```sh
fleet plugins inventory --station stn_123
```

### fleet plugins plan

Plan enabling or disabling the live-streaming plugin.

```text
fleet plugins plan --station ID --action enable|disable
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--action enable\|disable` | string | — | Enable or disable. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet plugins plan --station stn_123 --action enable
```

### fleet plugins show

Read a plugin operation.

```text
fleet plugins show --station ID --operation ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--operation ID` | string | — | Operation ID. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet plugins show --station stn_123 --operation op_123
```

### fleet plugins inspect

Ask the node to re-check a planned operation against the profile now.

```text
fleet plugins inspect --station ID --operation ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--operation ID` | string | — | Operation ID. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet plugins inspect --station stn_123 --operation op_123
```

### fleet plugins apply

Apply the reviewed plan.

```text
fleet plugins apply --station ID --operation ID --plan-digest SHA256
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |
| `--operation ID` | string | — | Operation ID. **Required.** |
| `--plan-digest SHA256` | string | — | Reviewed plan digest. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet plugins apply --station stn_123 --operation op_123 --plan-digest 9c1e…
```

### fleet plugins history

Past plugin operations on a station.

```text
fleet plugins history --station ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet plugins history --station stn_123
```

### fleet plugins inventory

What the station's harness has installed.

```text
fleet plugins inventory --station ID
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station ID` | string | — | Station ID. **Required.** |

**Needs:** A person's token: `$AGENTPOD_TOKEN`, or the credential `fleet login` stored. The hub refuses an agent's token on these routes, and answers only about what the signed-in person owns.

```sh
fleet plugins inventory --station stn_123
```

## fleet settings

Hub-wide settings: signup, transcription, speech.

```text
fleet settings <show|signup|transcription|speech> ...
```

Subcommands: [`show`](#fleet-settings-show), [`signup`](#fleet-settings-signup), [`transcription`](#fleet-settings-transcription), [`speech`](#fleet-settings-speech).

`fleet settings -h` prints:

```text
usage:
  fleet settings show
  fleet settings signup [enable|disable]
  fleet settings transcription [show|set --file PATH|- |test]
  fleet settings speech [show|set --file PATH|- |test]
```

**Needs:** A workspace admin's token. Anyone else is refused with 403.

**Exit status:** As below for each verb; with no verb, prints the usage and exits 2.

```sh
fleet settings show
```

### fleet settings show

Every hub-wide setting.

```text
fleet settings show
```

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet settings show
```

### fleet settings signup

Whether new people may sign up (older hubs).

```text
fleet settings signup [enable|disable]
```

With no argument it reads; each direction has to be named, so a forgotten word never reopens signup. On a hub that signs in through an account service (every current hub), this record is managed there: the hub answers 410 `managed_by_org_plane` with the account service's URL, which this prints, and the command exits 1. It works as described only against an older hub that still issues its own tokens.

Subcommands: [`enable`](#fleet-settings-signup-enable), [`disable`](#fleet-settings-signup-disable).

**Needs:** A workspace admin's token. Anyone else is refused with 403.

**Exit status:** As above; 2 for any word other than enable or disable.

```sh
fleet settings signup
```

#### fleet settings signup enable

Open signup (older hubs).

```text
fleet settings signup enable
```

On a hub that signs in through an account service (every current hub), this record is managed there: the hub answers 410 `managed_by_org_plane` with the account service's URL, which this prints, and the command exits 1. It works as described only against an older hub that still issues its own tokens.

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet settings signup enable
```

#### fleet settings signup disable

Close signup (older hubs).

```text
fleet settings signup disable
```

On a hub that signs in through an account service (every current hub), this record is managed there: the hub answers 410 `managed_by_org_plane` with the account service's URL, which this prints, and the command exits 1. It works as described only against an older hub that still issues its own tokens.

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet settings signup disable
```

### fleet settings transcription

The voice-note transcription default. Bare, it shows the setting.

```text
fleet settings transcription [show|set --file PATH|-|test]
```

See [Voice notes](/use/voice/).

Subcommands: [`show`](#fleet-settings-transcription-show), [`set`](#fleet-settings-transcription-set), [`test`](#fleet-settings-transcription-test).

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet settings transcription
```

#### fleet settings transcription show

The transcription setting.

```text
fleet settings transcription show
```

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet settings transcription show
```

#### fleet settings transcription set

Replace the transcription setting with a document.

```text
fleet settings transcription set --file PATH|-
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--file PATH\|-` | string | — | Settings document, or - for stdin. **Required.** |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet settings transcription set --file transcription.json
```

#### fleet settings transcription test

Ask the hub to try the configured transcription service.

```text
fleet settings transcription test
```

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet settings transcription test
```

### fleet settings speech

The spoken-reply default. Bare, it shows the setting.

```text
fleet settings speech [show|set --file PATH|-|test]
```

See [Voice notes](/use/voice/).

Subcommands: [`show`](#fleet-settings-speech-show), [`set`](#fleet-settings-speech-set), [`test`](#fleet-settings-speech-test).

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet settings speech
```

#### fleet settings speech show

The speech setting.

```text
fleet settings speech show
```

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet settings speech show
```

#### fleet settings speech set

Replace the speech setting with a document.

```text
fleet settings speech set --file PATH|-
```

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--file PATH\|-` | string | — | Settings document, or - for stdin. **Required.** |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet settings speech set --file speech.json
```

#### fleet settings speech test

Ask the hub to try the configured speech service.

```text
fleet settings speech test
```

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet settings speech test
```

## fleet bridge

The board roster: which agent claims from which board.

```text
fleet bridge <list|add|set|rm|switch-check|restore-token|related-work|checkpoint-attempts|checkpoint-settle|checkpoint-detached> ...
```

This table is the gate on an agent doing anything at all: a staffed, online agent claims no card until a row points it at a board. No verb here prints a credential. See [Working a board](/use/boards/).

Subcommands: [`list`](#fleet-bridge-list), [`add`](#fleet-bridge-add), [`set`](#fleet-bridge-set), [`rm`](#fleet-bridge-rm), [`switch-check`](#fleet-bridge-switch-check), [`restore-token`](#fleet-bridge-restore-token), [`related-work`](#fleet-bridge-related-work), [`checkpoint-attempts`](#fleet-bridge-checkpoint-attempts), [`checkpoint-settle`](#fleet-bridge-checkpoint-settle), [`checkpoint-detached`](#fleet-bridge-checkpoint-detached).

`fleet bridge -h` prints:

```text
usage:
  fleet bridge list
  fleet bridge add --key K --board B --station S (--token T | --credential-source station-plane)
                   [--mcp-token M] [--mode M] [--concurrency N] [--profile P] [--wait-ms N]
                   [--enabled true|false] [--principal P --organization O --audience A]
  fleet bridge set KEY [--board B] [--station S] [--mode M] [--enabled true|false]
                   [--token T] [--mcp-token M] [--concurrency N] [--profile P] [--wait-ms N]
                   [--credential-source station-plane [--principal P --organization O --audience A]]
                   [--credential-source none --token T]
  fleet bridge rm KEY
  fleet bridge switch-check
  fleet bridge restore-token KEY
  fleet bridge related-work BOARD on|off
  fleet bridge checkpoint-attempts
  fleet bridge checkpoint-settle ATTEMPT --evidence TEXT
  fleet bridge checkpoint-detached ATTEMPT --evidence TEXT
```

**Needs:** A workspace admin's token. Anyone else is refused with 403.

**Exit status:** As below for each verb; with no verb, prints the usage and exits 2.

```sh
fleet bridge list
```

### fleet bridge list

Every roster row.

```text
fleet bridge list
```

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet bridge list
```

### fleet bridge add

Add a roster row.

```text
fleet bridge add --key K --board B --station S (--token T | --credential-source station-plane)
                 [--mcp-token M] [--mode M] [--concurrency N] [--profile P] [--wait-ms N]
                 [--enabled true|false] [--principal P --organization O --audience A]
```

The required flags are reported together when missing. A token row needs `--token`. `--credential-source station-plane` adds a source row instead, with no claim token: the hub exchanges the station occupant's own plane identity on each board request. With no `--principal`, `--organization` or `--audience` the hub fills in all three (the station's occupant, the workspace's organization and its own SuperPipeline origin), the only values it would admit; give all three or none. A `--token` on a source row exits 2.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--key K` | string | — | Roster key (add). **Required.** |
| `--board B` | string | — | SuperPipeline board id. **Required.** |
| `--station S` | string | — | Station id the work runs on. **Required.** |
| `--token T` | string | — | SuperPipeline agent token (claims). |
| `--credential-source station-plane` | string | — | Station-plane, or none to return to a token (set). |
| `--principal P` | string | — | The station occupant's prn_ id (station-plane). |
| `--organization O` | string | — | The workspace's org_ id (station-plane). |
| `--audience A` | string | — | This deployment's SuperPipeline origin (station-plane). |
| `--mcp-token M` | string | — | Run-scoped token the harness spends. |
| `--mode M` | string | — | Permission mode. |
| `--concurrency N` | int | `0` | Max cards at once; 0 leaves the hub's value. |
| `--profile P` | string | — | Profile key. |
| `--wait-ms N` | int | `0` | How long a permission request waits for an answer, in ms; 0 leaves the hub's value. |
| `--enabled true\|false` | string | — | True or false. |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet bridge add --key reviewer --board brd_123 --station stn_123 --credential-source station-plane
```

### fleet bridge set

Change some fields of a roster row; the rest stay.

```text
fleet bridge set KEY [--board B] [--station S] [--mode M] [--enabled true|false]
                 [--token T] [--mcp-token M] [--concurrency N] [--profile P] [--wait-ms N]
                 [--credential-source station-plane [--principal P --organization O --audience A]]
                 [--credential-source none --token T]
```

Refuses a change with no fields, which the hub would otherwise answer 200 for and change nothing. `--credential-source station-plane` gives a token row a plane credential source in place: the hub exchanges the agent's own identity for a short-lived grant on each board request and drops the stored claim token. A run-scoped `--mcp-token`, the harness's own board tools, is kept or can be set on the source row. The token row's claim token is kept aside, encrypted, until the first claim on the source succeeds; until then `fleet bridge restore-token KEY` undoes the switch. The principal must occupy the row's station (any harness) and be an agent of the workspace's organization, and the audience must be the hub's own SuperPipeline origin (`SUPERPIPELINE_BASE_URL`); anything else is refused; with none of `--principal`, `--organization` and `--audience` the hub fills them in. `--credential-source none` returns the row to a token and needs `--token`.

| Argument | Meaning |
|---|---|
| `KEY` | the roster key |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--board B` | string | — | SuperPipeline board id. |
| `--station S` | string | — | Station id the work runs on. |
| `--token T` | string | — | SuperPipeline agent token (claims). |
| `--credential-source station-plane\|none` | string | — | Station-plane, or none to return to a token (set). |
| `--principal P` | string | — | The station occupant's prn_ id (station-plane). |
| `--organization O` | string | — | The workspace's org_ id (station-plane). |
| `--audience A` | string | — | This deployment's SuperPipeline origin (station-plane). |
| `--mcp-token M` | string | — | Run-scoped token the harness spends. |
| `--mode M` | string | — | Permission mode. |
| `--concurrency N` | int | `0` | Max cards at once; 0 leaves the hub's value. |
| `--profile P` | string | — | Profile key. |
| `--wait-ms N` | int | `0` | How long a permission request waits for an answer, in ms; 0 leaves the hub's value. |
| `--enabled true\|false` | string | — | True or false. |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet bridge set reviewer --board brd_456
```

### fleet bridge rm

Remove a roster row.

```text
fleet bridge rm KEY
```

| Argument | Meaning |
|---|---|
| `KEY` | the roster key |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet bridge rm reviewer
```

### fleet bridge switch-check

Which token rows would pass a switch to station-plane sign-in now.

```text
fleet bridge switch-check
```

Read-only. For every roster row that still claims with a token, the checks a switch to station-plane sign-in runs (`fleet bridge set KEY --credential-source station-plane`, or `fleet bench stage add` on that row's board and station): the station's occupant, the workspace's organization, the occupant as an agent principal, and a trial exchange of its grant at this hub's audience, which must carry the `claim` and `run` scopes. Each row reports `wouldPass`, and when not, the refusal the switch would give. Nothing is written; the exchanged grant is verified and dropped.

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet bridge switch-check
```

### fleet bridge restore-token

Undo a switch to station-plane sign-in, back to the row's previous claim token.

```text
fleet bridge restore-token KEY
```

A token row switched to a credential source (by `fleet bridge set --credential-source station-plane` or `fleet bench stage add`) keeps its claim token, encrypted as before, until its first claim on the source is accepted. Until then this returns the row to that token and drops the source, with no new token. After it, or for a row that never had a token, it is refused (409 `NO_TOKEN_TO_RESTORE`): set a new one with `fleet bridge set KEY --credential-source none --token spa_…`. No token is sent or printed.

| Argument | Meaning |
|---|---|
| `KEY` | the roster key |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet bridge restore-token reviewer
```

### fleet bridge related-work

Switch a board's Related prior work section on or off.

```text
fleet bridge related-work BOARD on|off
```

The earlier work SuperLibrary finds for a claimed card, put into the card's prompt as reference material. On for every board until switched off; the next claim on the board reads the new value. Anything but `on` or `off` exits 2 without calling the hub.

| Argument | Meaning |
|---|---|
| `BOARD` | a SuperPipeline `brd_` id |
| `STATE` | `on` or `off` |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet bridge related-work brd_0000000000000001 off
```

### fleet bridge checkpoint-attempts

Unresolved checkpoint attempts in this workspace.

```text
fleet bridge checkpoint-attempts
```

Each attempt's phase, run and epoch; `superseded` when the installed profile has replaced the one it was made under; `effectPossible` once a source may have been admitted. Nothing here is a credential.

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet bridge checkpoint-attempts
```

### fleet bridge checkpoint-settle

Settle one unresolved checkpoint attempt as retired, with evidence.

```text
fleet bridge checkpoint-settle ATTEMPT --evidence TEXT
```

For an attempt the hub cannot retire by itself. Deletes nothing: the attempt ends `retired` with your evidence beside what was already recorded, and the node is told it is no longer current. Without an ATTEMPT, or with evidence under 20 characters, exits 2 without calling the hub.

| Argument | Meaning |
|---|---|
| `ATTEMPT` | an `attempt_` id from `fleet bridge checkpoint-attempts` |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--evidence TEXT` | string | — | What you checked, and why nothing it started is still outstanding. **Required.** |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet bridge checkpoint-settle attempt_0123 --evidence "node journal shows the record cancelled; no bench lease held"
```

### fleet bridge checkpoint-detached

Record a remote bench stage's station as detached, after restoring it by hand.

```text
fleet bridge checkpoint-detached ATTEMPT --evidence TEXT
```

For an ended remote attempt whose station the agent's node will not detach (the detach sweep logs `remote.detach.invalid` on every pass), which keeps the station busy. First restore the station's own terminal on its node by hand. The hub then records the detach as confirmed and the station takes work again. It asks no node, changes nothing else, and is audited with your evidence. Refused (409) while the attempt is still in progress (`in_progress`; settle it first), and for a station already detached, or never attached as with a one-shot attempt (`not_attached`). Without an ATTEMPT, or with evidence under 20 characters, exits 2 without calling the hub.

| Argument | Meaning |
|---|---|
| `ATTEMPT` | an ended remote attempt's `attempt_` id |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--evidence TEXT` | string | — | What you checked on the station's node, and how its terminal was restored. **Required.** |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet bridge checkpoint-detached attempt_0123 --evidence "restored the profile's terminal by hand; no bench journal left"
```

## fleet bench

Bench stages: a board's checkpoint work on a SuperBench host, set up from the hub.

```text
fleet bench <stage|doctor|watch|unwatch> ...
```

A stage is two records that must agree: the node's private coordinator registry profile (repositories with their clone URLs, the worker command, the launch) and the hub's checkpoint profile (the pins every claim is checked against). These verbs write both, in that order, and the hub's pins come from the node's own reply, including `registry_sha256`. Nothing restarts. No reply carries a clone URL, a worker argument or a credential. See [Registered bench launch](https://github.com/SuperJackfruitLabs/agentpod/blob/main/docs/BENCH_REGISTERED_LAUNCH.md).

Subcommands: [`stage`](#fleet-bench-stage), [`doctor`](#fleet-bench-doctor), [`watch`](#fleet-bench-watch), [`unwatch`](#fleet-bench-unwatch).

`fleet bench -h` prints:

```text
usage:
  fleet bench stage list
  fleet bench stage add NAME --board B --station S --agent agt_… --checkpoint-repo N
                       --repo name=N,provider=forge|github,repository=OWNER/REPO,clone=URL[,base=B][,format=sha1|sha256] ...
                       --worker PATH [--worker-arg A ...] [--env K=V ...] [--launch registered-v1|grouped]
                       | --execution remote --bench-node NODE
                       [--cards-choose [--default-repo N ...]]
                       [--source-tenant tnt_…] [--stage-id ID] [--bridge-key K] [--repin] [--keep-bench] [--allow-unchanged]
                       [--task-timeout D] [--checks-only]
  fleet bench stage set NAME [--board B] [--station S] [--agent agt_…] [--checkpoint-repo N] [--repo ... ...]
                       [--worker PATH [--worker-arg A ...] [--env K=V ...] [--launch L]]
                       [--execution one-shot|remote] [--bench-node NODE]
                       [--cards-choose[=false]] [--default-repo N ... | --no-default-repo]
                       [--source-tenant tnt_…] [--stage-id ID] [--repin] [--refresh] [--keep-bench[=false]]
                       [--allow-unchanged[=false]] [--task-timeout D] [--checks-only[=false]]
  fleet bench stage rm NAME [--restore-token]
  fleet bench doctor NAME | --station S [--execution remote --bench-node NODE] [--json]
  fleet bench watch CARD --public-key FILE [--hours N] [--certificate-out FILE] [--known-hosts-out FILE]
  fleet bench unwatch CARD

A stage is the node's private registry profile and the hub's checkpoint profile,
written together: the node writes its registry and answers with its own
registry_sha256, and the hub pins that. No restart, no hand-written JSON.
--repo is the stage's allow-list of repositories. With --cards-choose each
card chooses a subset of it, and its bench holds only those; --default-repo is
what a card that names none gets. add, set and doctor print the stage's policy
under the SuperPipeline stage field it goes in: checkpointPolicy, or
cardCheckpointPolicy with --cards-choose; one policy names every agent registered
against the same --stage-id on the board, and doctor compares it with the board's.
--allow-unchanged lets a stage that makes no commit settle. --task-timeout is
how long one card's task may run (and a remote stage's turn, retries included):
5m to 60m, 30m by default. --checks-only (remote) gives the stage's agent its
own copy of the card's bench and settles the writer's checkpoint unchanged.
Moving a stage to another board is one
"stage set NAME --board B". A card's bench is kept from stage to stage and
cleared once the card is done, cancelled or dormant; the hub never clears the
benches of a stage set --keep-bench. A stage is one-shot by default: the bench
host runs --worker as one task. With --execution remote the station's agent
(Hermes) works in the card's bench from its own node, over SSH, through the
bench host's node named by --bench-node. watch gets you a read-only SSH
certificate for a card's bench (15 minutes, renewable while the grant lasts,
8 hours by default) for the public key you give; your private key never
leaves your machine. It prints the ssh command. unwatch ends your grant.
```

**Needs:** A workspace admin's token. Anyone else is refused with 403.

**Exit status:** As below for each verb; with no verb, prints the usage and exits 2.

```sh
fleet bench stage list
```

### fleet bench stage

Add, change, list or remove a bench stage.

```text
fleet bench stage <list|add|set|rm> ...
```

Subcommands: [`list`](#fleet-bench-stage-list), [`add`](#fleet-bench-stage-add), [`set`](#fleet-bench-stage-set), [`rm`](#fleet-bench-stage-rm).

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet bench stage list
```

#### fleet bench stage list

Every stage in the workspace, and whether its node serves it as pinned.

```text
fleet bench stage list
```

Each stage's `served` is `served` (the node advertises exactly the pinned target), `drifted` (with the fields that differ), `missing`, or `unknown` (the node could not be asked). A profile still loaded from the legacy profile file shows `origin: file-only`.

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet bench stage list
```

#### fleet bench stage add

Set up one stage: roster row, node registry profile and hub profile.

```text
fleet bench stage add NAME --board B --station S --agent agt_… --checkpoint-repo N
                     --repo name=N,provider=P,repository=OWNER/REPO,clone=URL[,base=B][,format=F] ...
                     --worker PATH [--worker-arg A ...] [--env K=V ...] [--launch registered-v1|grouped]
                     | --execution remote --bench-node NODE
                     [--cards-choose [--default-repo N ...]]
                     [--source-tenant tnt_…] [--stage-id ID] [--bridge-key K] [--repin] [--keep-bench] [--allow-unchanged]
                     [--task-timeout D] [--checks-only]
```

First, before anything is written, the station's roster row for the board is checked: a row to create, or a token row to switch to station-plane sign-in, must pass the switch's checks now, a trial exchange of the occupant's grant included, or the whole add is refused (409 `ROSTER_SWITCH_REFUSED`, naming any missing `claim` or `run` scope). A switched row claims every card on its board that way, so `fleet bridge switch-check` lists every token row and whether it would pass. Then, each step idempotent and each refusal naming the step: the node's registry profile (written atomically and reloaded; a refused change writes nothing); the roster row (created as a `station-plane` source row, or switched to one, its token kept aside until its first claim on the source: the reply's `rosterSwitched` names it, and `fleet bridge restore-token KEY` undoes it); the hub's checkpoint profile, built from the station, the roster, the hub's own service grant (the reporter) and the node's reply. Other stages on the same node are re-pinned to the node's new digest in the same write. `--repo` is the stage's allow-list: a claim's policy names exactly these repositories, unless `--cards-choose`: then each card chooses a subset of them in SuperPipeline, the hub's claims ask for claim protocol v2 and recompute the card's narrowing, and the node prepares each card's bench with only its choice. `--default-repo` (repeatable) is what a card that names none gets; it must hold `--checkpoint-repo` unless it is one repository. A card's choice is fixed once its bench exists. The reply prints the stage's policy under the SuperPipeline stage field it goes in: `checkpointPolicy`, or with `--cards-choose` `cardCheckpointPolicy`, and the steps still manual. That policy is one for every stage registered against the same SuperPipeline stage (the same board and `--stage-id`): its `executors` names each stage's agent and station, and the reply's `policyStages` names the stages. Where they disagree on anything else (repositories, node, reporter, `allowUnchanged`) the reply's `policyConflicts` names each field and value, since one policy holds one. `--allow-unchanged` prints `allowUnchanged: true`, so a stage whose work makes no commit (reproduce a bug, verify a commit) settles rather than being refused `unchanged`. No route writes the policy to the board yet: a person sets it there. `--task-timeout D` (a duration such as `45m`, from `5m` to `60m`; `30m` when not given) is how long one card's task may run; for a remote stage it bounds the agent's turn from the first start, across dirty-tree retries and hub restarts, after which the session is ended and the board reclaims the run. `--checks-only` (a remote stage only) is a stage that checks the work and changes nothing: its agent works in its own copy of the card's bench, which the bench host's node recovers (SuperBench `recover`) from the writer's last confirmed checkpoint and lets go when the turn ends; the stage settles the writer's checkpoint unchanged, with the outcome the agent recorded (pass, or changes-needed with its findings), and a commit in the copy fails it. It implies `--allow-unchanged`. A card's claim is refused unless the stage's bench host holds the card's workspace (the host of its latest attempt that pushed a checkpoint); it never checks anywhere else. The hub refuses it when NODE does not advertise `bench.remote.checks-only` (`BENCH_NODE_UNSUPPORTED`). `--source-tenant` is needed only for the workspace's first stage. A stage is `one-shot` by default: the bench host's node runs `--worker` as one task. `--execution remote --bench-node NODE` instead has the station's agent, which must be Hermes, work in the card's bench from its own node over SSH; the registry profile is written on NODE with launch `remote-v1` and no worker. The hub refuses it when NODE does not advertise `bench.remote.credential` (`BENCH_NODE_UNSUPPORTED`), the station's node does not advertise `bench.remote.attach` (`STATION_NODE_UNSUPPORTED`), or the station is not Hermes (`REMOTE_HARNESS_UNSUPPORTED`). Missing required flags are named together and exit 2.

| Argument | Meaning |
|---|---|
| `NAME` | the stage's name: the node registry profile id and the coordinator profile id |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--board B` | string | — | SuperPipeline board id (brd_). **Required.** |
| `--station S` | string | — | Station id the stage runs on. **Required.** |
| `--agent agt_…` | string | — | The SuperPipeline board agent (agt_) linked to the station's occupant. **Required.** |
| `--checkpoint-repo N` | string | — | The repository the harness starts in. **Required.** |
| `--repo SPEC` | string | — | Name=N,provider=forge\|github,repository=OWNER/REPO,clone=URL[,base=B][,format=sha1\|sha256] (repeatable). **Required.** |
| `--worker PATH` | string | — | Absolute path of the worker command on the bench host; required unless `--execution` remote. |
| `--worker-arg A` | string | — | One argument after `--worker` (repeatable). |
| `--execution one-shot\|remote` | string | — | One-shot (the default: the bench host runs `--worker`) or remote (the station's agent works in the bench from its own node). |
| `--bench-node NODE` | string | — | With `--execution` remote: the node whose bench host holds the card's bench. |
| `--env K=V` | string | — | KEY=VALUE for the worker: PATH, LANG, LC_ALL, TZ or TERM (repeatable). |
| `--launch L` | string | — | Registered-v1 (default) or grouped. |
| `--source-tenant tnt_…` | string | — | The SuperPipeline tenant (tnt_); default: this workspace's other stages'. |
| `--stage-id ID` | string | — | The SuperPipeline stage it serves, named in the printed policy's next step. |
| `--bridge-key K` | string | — | Roster key for the stage's bridge row (add). |
| `--repin` | bool | `false` | Re-pin the node registry's worker and coordinator digests to the installed bytes. |
| `--keep-bench` | bool | `false` | Never clear this stage's benches, even once a card is done, cancelled or dormant; `--keep-bench`=false clears them again (the default). |
| `--allow-unchanged` | bool | `false` | The stage's work may settle with no new commit (reproduce, verify); `--allow-unchanged`=false refuses that again (the default). |
| `--task-timeout D` | string | — | How long one card's task may run, and a remote stage's turn with its retries: 5m to 60m (default 30m). |
| `--checks-only` | bool | `false` | A remote stage that only checks the work, in its own copy of the card's bench; settles the writer's checkpoint unchanged (`--checks-only`=false turns it off). |
| `--cards-choose` | bool | `false` | Each card chooses its repositories from `--repo`, the allow-list (set: `--cards-choose`=false turns it off). |
| `--default-repo N` | string | — | With `--cards-choose`: a repository a card that names none gets (repeatable). |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet bench stage add review --board brd_0123456789abcdef --station stn_123 --agent agt_abc123 \
  --repo name=app,provider=forge,repository=example/app,clone=ssh://git@forge.example:2222/example/app.git,base=main \
  --checkpoint-repo app --worker /usr/local/libexec/bench-harness --source-tenant tnt_0123456789abcdef
```

#### fleet bench stage set

Change one stage; the hub's pins and the node's target are re-derived.

```text
fleet bench stage set NAME [--board B] [--station S] [--agent agt_…] [--checkpoint-repo N] [--repo SPEC ...]
                     [--worker PATH [--worker-arg A ...] [--env K=V ...] [--launch L]]
                     [--execution one-shot|remote] [--bench-node NODE]
                     [--cards-choose[=false]] [--default-repo N ... | --no-default-repo]
                     [--source-tenant tnt_…] [--stage-id ID] [--repin] [--refresh] [--keep-bench[=false]]
                     [--allow-unchanged[=false]] [--task-timeout D] [--checks-only[=false]]
```

Fields not given keep their value on the node and in the hub. `--board` moves the stage and its roster row to another board in one write. `--repo` replaces the whole allow-list. `--cards-choose` lets each card choose from it and `--cards-choose=false` stops that (and drops the default); `--default-repo` replaces the default and `--no-default-repo` removes it. `--repin` re-pins the node's worker and coordinator digests after an update; `--refresh` re-derives the hub's pins (occupant, owner, occupancy epoch, roster profile, reporter) and changes nothing else. A stage moved to a station on another node needs its `--repo` list and `--worker` again. `--execution` switches a stage between `one-shot` and `remote` in the same write: a switch to `one-shot` needs `--worker` again, a remote stage's `--bench-node` is kept unless given, and a bench moved to another node needs its `--repo` list again. An attempt already running keeps its retained authority and is retired by the existing stale-owner path. Also takes over a stage still loaded from the legacy profile file. A card keeps its bench from stage to stage and across review bounces; the hub clears it (its tree and quota) once the card is done, cancelled or dormant (`BENCH_DORMANT_AFTER_HOURS`, 72 by default). `--keep-bench` means the hub never clears this stage's benches, and `--keep-bench=false` returns to the default. `--allow-unchanged` and `--allow-unchanged=false` turn the printed policy's `allowUnchanged` on and off. `--task-timeout D` (`5m` to `60m`) changes how long one card's task may run, from the next card on: an attempt already running keeps the timeout it was claimed with, and the stage's profile is not replaced. `--checks-only` and `--checks-only=false` turn a remote stage's checking on and off the same way, from the next card on (a stage that becomes one-shot stops checking). The reply's `changed` names each pin the write changed, and `keepBench`, `allowUnchanged`, `taskTimeoutSeconds` or `checksOnly` when it changed, each with its value before and after; its policy is printed as `checkpointPolicy` or, for a stage whose cards choose, `cardCheckpointPolicy`.

| Argument | Meaning |
|---|---|
| `NAME` | the stage's name |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--board B` | string | — | SuperPipeline board id (brd_). |
| `--station S` | string | — | Station id the stage runs on. |
| `--agent agt_…` | string | — | The SuperPipeline board agent (agt_) linked to the station's occupant. |
| `--checkpoint-repo N` | string | — | The repository the harness starts in. |
| `--repo SPEC` | string | — | Name=N,provider=forge\|github,repository=OWNER/REPO,clone=URL[,base=B][,format=sha1\|sha256] (repeatable). |
| `--worker PATH` | string | — | Absolute path of the worker command on the bench host. |
| `--execution one-shot\|remote` | string | — | One-shot (the default: the bench host runs `--worker`) or remote (the station's agent works in the bench from its own node). |
| `--bench-node NODE` | string | — | With `--execution` remote: the node whose bench host holds the card's bench. |
| `--repin` | bool | `false` | Re-pin the node registry's worker and coordinator digests to the installed bytes. |
| `--refresh` | bool | `false` | Re-derive the hub's pins and the node's target, changing nothing else (set). |
| `--keep-bench` | bool | `false` | Never clear this stage's benches, even once a card is done, cancelled or dormant; `--keep-bench`=false clears them again (the default). |
| `--allow-unchanged` | bool | `false` | The stage's work may settle with no new commit (reproduce, verify); `--allow-unchanged`=false refuses that again (the default). |
| `--task-timeout D` | string | — | How long one card's task may run, and a remote stage's turn with its retries: 5m to 60m (default 30m). |
| `--checks-only` | bool | `false` | A remote stage that only checks the work, in its own copy of the card's bench; settles the writer's checkpoint unchanged (`--checks-only`=false turns it off). |
| `--cards-choose` | bool | `false` | Each card chooses its repositories from `--repo`, the allow-list (set: `--cards-choose`=false turns it off). |
| `--default-repo N` | string | — | With `--cards-choose`: a repository a card that names none gets (repeatable). |
| `--no-default-repo` | bool | `false` | Remove the stage's default repositories (set). |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet bench stage set review --board brd_fedcba9876543210
```

#### fleet bench stage rm

Remove a stage from its node's registry and from the hub.

```text
fleet bench stage rm NAME [--restore-token]
```

The roster row is kept (`fleet bridge rm KEY` removes it). A node that no longer has the profile is not an error. `--restore-token` also returns the row to the claim token it held before `add` switched it to station-plane sign-in, while the row still keeps it (until its first claim on the source); otherwise it is refused before anything is removed (409 `NO_TOKEN_TO_RESTORE`).

| Argument | Meaning |
|---|---|
| `NAME` | the stage's name |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--restore-token` | bool | `false` | Rm: also return the stage's roster row to the claim token it held before add switched it. |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet bench stage rm review
```

### fleet bench doctor

Check everything a stage needs before its first card.

```text
fleet bench doctor NAME | --station S [--execution remote --bench-node NODE] [--json]
```

One PASS or FAIL line per check, each failure with its next step: this hub's coordinator flag, control pair and SuperPipeline audience; the station's occupant and node; the node's registry (configured, valid), benchd (reachable, managed, free space on its data and state volumes), the worker's and node's pinned digests against the installed bytes; the roster row, its credential source, a trial exchange of the agent's grant (`claim` and `run`), the run-only MCP token and the owner's dispatch grant; the hub's service grant (`checkpoints:submit` and `checkpoints:read`); and, for a stage, the hub's pins, the node's served target and its SuperPipeline stage id, its task timeout (`stage: task timeout`), whether the stages registered against that SuperPipeline stage agree on one policy (`stage: one policy`), and the board's stored policy against that one, each difference named (`stage: board policy`; read with the stage agent's own credential, which needs SuperPipeline's `read` scope, a WARN line when it cannot read the board). For a remote stage, the station's Hermes as its own node sees it (`station:` lines: terminal backend, credential files, the SSH control socket path's length, the agentpod-live plugin, the ACP and MCP extras, and a model credential, named but never shown, which is a WARN line when none is found). A stage with no stage id (one adopted from the profile file) is a WARN line naming `--stage-id`, not a failure. `--station S` checks a station before its stage exists. Its token roster row is not a failure there: it is reported as the row `stage add` will switch to station-plane sign-in, with the result of the switch's trial exchange. With `--execution remote --bench-node NODE` it checks the station for a remote stage: what `stage add` would refuse about the placement (`remote:` lines: NODE in this workspace and advertising `bench.remote.credential`, the station's node advertising `bench.remote.attach`, a Hermes station), the Hermes preflight on the station's own node, and the registry and benchd checks on NODE. Then the steps no verb takes (Accounts and SuperPipeline) and the stage's policy, under the SuperPipeline stage field it goes in: `checkpointPolicy`, or `cardCheckpointPolicy` for a stage whose cards choose. Changes nothing. Exits 1 when a check failed.

| Argument | Meaning |
|---|---|
| `NAME` | a stage name; or give --station for a station with no stage yet |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--station S` | string | — | Check a station with no stage yet. |
| `--execution remote` | string | — | With `--station`: the stage it will serve is one-shot (the default) or remote. |
| `--bench-node NODE` | string | — | With `--station` `--execution` remote: the node whose bench host will hold the card's bench. |
| `--json` | bool | `false` | Print the hub's report as JSON. |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

**Exit status:** 0 when every check passed, 1 when one failed, 2 for a usage error.

```sh
fleet bench doctor review
```

### fleet bench watch

Get a read-only SSH certificate for a card's bench, and the ssh command that uses it.

```text
fleet bench watch CARD --public-key FILE [--hours N] [--certificate-out FILE] [--known-hosts-out FILE]
```

The hub finds the card's bench from its newest prepared checkpoint attempt and asks the bench host's node (`bench.watch`) to grant you, as the principal `agentpod:<your user id>`, read access to that bench for `--hours` (1 to 24, 8 by default), and to have SuperBench sign a watcher certificate for the public key in `--public-key`. Your private key never leaves your machine: a `--public-key` file that holds a private key is refused before any request. The certificate is written to `--certificate-out` (default: the key's path without `.pub`, plus `-cert.pub`, where OpenSSH looks for it beside `-i`) and the bench host's key to `--known-hosts-out` as one `[ADDRESS]:PORT KEY` line (default: the key's path without `.pub`, plus `-known_hosts`), both mode 0644. It prints the `ssh` command, the bench's working directory, and when the certificate and the grant expire. The session is read-only: commands run, writes fail. A certificate lasts 15 minutes; run the verb again for a new one while the grant lasts. Refusals: `no bench for this card` (404); the bench node does not advertise `bench.watch` (409, `fleet nodes update`); `watching is off on this bench host` (409); the node is offline (503).

| Argument | Meaning |
|---|---|
| `CARD` | the SuperPipeline card (`card_`) whose bench to watch |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--public-key FILE` | string | — | The OpenSSH public key (.pub) the certificate is for. **Required.** |
| `--hours N` | int | `0` | How long the watch grant lasts, 1 to 24 hours (default: the hub's, 8). |
| `--certificate-out FILE` | string | — | Where to write the certificate (default: the key's path without .pub, plus -cert.pub). |
| `--known-hosts-out FILE` | string | — | Where to write the bench host's known_hosts line (default: the key's path without .pub, plus -known_hosts). |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

**Exit status:** 0 when the certificate was written, 1 when the hub or the node refused, 2 for a usage error.

```sh
fleet bench watch card_0123abcd --public-key watch.pub
```

### fleet bench unwatch

End your watch grants on a card's bench.

```text
fleet bench unwatch CARD
```

Asks the bench host's node (`bench.unwatch`) to remove every grant your principal holds on the card's bench, and prints how many it removed. A certificate already issued stops working with its grant.

| Argument | Meaning |
|---|---|
| `CARD` | the card whose bench you watched |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet bench unwatch card_0123abcd
```

## fleet principals

Identities, service principals and their credentials.

```text
fleet principals <verb> ...
```

Only `list` works against a current hub; the rest are managed by the account service.

Subcommands: [`list`](#fleet-principals-list), [`suspend`](#fleet-principals-suspend), [`restore`](#fleet-principals-restore), [`add-service`](#fleet-principals-add-service), [`add-credential`](#fleet-principals-add-credential), [`revoke-credential`](#fleet-principals-revoke-credential).

`fleet principals -h` prints:

```text
usage:
  fleet principals list
  fleet principals suspend ID
  fleet principals restore ID
  fleet principals add-service HANDLE --client CLIENT --scope SCOPE[,SCOPE]
  fleet principals add-credential PRN_ID --client CLIENT
  fleet principals revoke-credential SVC_ID
```

**Needs:** A workspace admin's token. Anyone else is refused with 403.

**Exit status:** As below for each verb; with no verb, prints the usage and exits 2.

```sh
fleet principals list
```

### fleet principals list

Who exists in this workspace, read through the account service.

```text
fleet principals list
```

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet principals list
```

### fleet principals suspend

Suspend a principal, reversibly (older hubs).

```text
fleet principals suspend ID
```

On a hub that signs in through an account service (every current hub), this record is managed there: the hub answers 410 `managed_by_org_plane` with the account service's URL, which this prints, and the command exits 1. It works as described only against an older hub that still issues its own tokens.

| Argument | Meaning |
|---|---|
| `ID` | a `prn_` id |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet principals suspend prn_123
```

### fleet principals restore

Undo a suspension (older hubs).

```text
fleet principals restore ID
```

On a hub that signs in through an account service (every current hub), this record is managed there: the hub answers 410 `managed_by_org_plane` with the account service's URL, which this prints, and the command exits 1. It works as described only against an older hub that still issues its own tokens.

| Argument | Meaning |
|---|---|
| `ID` | a `prn_` id |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet principals restore prn_123
```

### fleet principals add-service

Create a service principal with its first credential (older hubs).

```text
fleet principals add-service HANDLE --client CLIENT --scope SCOPE[,SCOPE]
```

The response carries the credential's secret once; it cannot be read again. On a hub that signs in through an account service (every current hub), this record is managed there: the hub answers 410 `managed_by_org_plane` with the account service's URL, which this prints, and the command exits 1. It works as described only against an older hub that still issues its own tokens.

| Argument | Meaning |
|---|---|
| `HANDLE` | the service's handle |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--client CLIENT` | string | — | The HUB_OAUTH_CLIENTS id whose audiences its tokens carry. **Required.** |
| `--scope SCOPE[,SCOPE]` | string | — | Comma-separated grant scopes, e.g. evidence:read. **Required.** |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet principals add-service evidence-reader --client superwitness --scope evidence:read
```

### fleet principals add-credential

Add a credential to a service principal: the first half of a rotation (older hubs).

```text
fleet principals add-credential PRN_ID --client CLIENT
```

The old credential keeps working until `revoke-credential`, so the consumer can switch with no gap. On a hub that signs in through an account service (every current hub), this record is managed there: the hub answers 410 `managed_by_org_plane` with the account service's URL, which this prints, and the command exits 1. It works as described only against an older hub that still issues its own tokens.

| Argument | Meaning |
|---|---|
| `PRN_ID` | the service principal's id |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--client CLIENT` | string | — | The HUB_OAUTH_CLIENTS id whose audiences its tokens carry. **Required.** |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet principals add-credential prn_123 --client superwitness
```

### fleet principals revoke-credential

Revoke one service credential (older hubs).

```text
fleet principals revoke-credential SVC_ID
```

On a hub that signs in through an account service (every current hub), this record is managed there: the hub answers 410 `managed_by_org_plane` with the account service's URL, which this prints, and the command exits 1. It works as described only against an older hub that still issues its own tokens.

| Argument | Meaning |
|---|---|
| `SVC_ID` | the credential's `svc_` id |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet principals revoke-credential svc_123
```

## fleet forge

The forge's access fence, planned from the organization plane's grants.

```text
fleet forge sync [--apply --confirm HASH] [--json]
```

The hub reads which repositories each agent may read or propose on, plans the `agents`, `agents-read` and `agents-closed` teams on the forge, keeps `card/**` and `superbench/checkpoints/**` branch protections on every repository in `agents` (the forge then refuses force-push and deletion of card and checkpoint branches), and applies a plan only when its hash is confirmed. Configure the hub with `FORGE_SYNC_ORG`, `FORGE_SYNC_SHARED_IDENTITY` and `FORGE_SYNC_PROTECTED`; protected accounts should include every human or bot account in the organization other than `Owners` members. With `FORGE_SYNC_AUTO=1` the hub also applies the plan on every reconcile sweep without a confirmation, but only when it has no legacy-team action, no conflict and adds no repository with Actions secrets to `agents`; those still wait for `--apply --confirm`, which lists the secrets first.

Subcommands: [`sync`](#fleet-forge-sync).

`fleet forge -h` prints:

```text
usage:
  fleet forge sync [--json]
  fleet forge sync --apply --confirm HASH [--json]

sync plans the forge's coarse fence (the agents, agents-read and agents-closed
teams) from the organization plane's access grants, and card/** and
superbench/checkpoints/** branch protections on every repository in agents, so
the forge refuses force-push and deletion of card and checkpoint branches. With
no flags it only checks: it prints the change and a plan hash. --apply --confirm
HASH applies the plan with that hash; the hub refuses if the forge or the
grants changed since the check.
```

**Needs:** A workspace admin's token. Anyone else is refused with 403.

**Exit status:** 0 on success; 1 when the hub refuses; with no verb, prints the usage and exits 2.

```sh
fleet forge sync
```

### fleet forge sync

Check the forge fence, or apply a checked plan.

```text
fleet forge sync [--apply --confirm HASH] [--json]
```

A check never writes: it prints the derived teams to create or change, legacy teams to delete or empty of agents, conflicts, Actions secrets readable by pull-request workflows, agents without a forge account, and the plan hash. `--apply --confirm HASH` applies that plan; the hub recomputes it and refuses on any difference.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--apply` | bool | `false` | Apply the plan whose hash `--confirm` names. |
| `--confirm HASH` | string | — | The plan hash a check printed. |
| `--json` | bool | `false` | Print the hub's reply as JSON. |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet forge sync --apply --confirm 3f2c…
```

## fleet grants

Dispatch authority, as a document (older hubs).

```text
fleet grants <list|show|set|rm> ...
```

On a hub that signs in through an account service (every current hub), this record is managed there: the hub answers 410 `managed_by_org_plane` with the account service's URL, which this prints, and the command exits 1. It works as described only against an older hub that still issues its own tokens. See [Dispatch and grants](/use/grants/).

Subcommands: [`list`](#fleet-grants-list), [`show`](#fleet-grants-show), [`set`](#fleet-grants-set), [`rm`](#fleet-grants-rm).

`fleet grants -h` prints:

```text
usage:
  fleet grants list
  fleet grants show PRINCIPAL_ID
  fleet grants set PRINCIPAL_ID --file PATH|-
  fleet grants rm PRINCIPAL_ID
```

**Needs:** A workspace admin's token. Anyone else is refused with 403.

**Exit status:** As below for each verb; with no verb, prints the usage and exits 2.

```sh
fleet grants list
```

### fleet grants list

Every grant.

```text
fleet grants list
```

On a hub that signs in through an account service (every current hub), this record is managed there: the hub answers 410 `managed_by_org_plane` with the account service's URL, which this prints, and the command exits 1. It works as described only against an older hub that still issues its own tokens.

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet grants list
```

### fleet grants show

One principal's grant.

```text
fleet grants show PRINCIPAL_ID
```

On a hub that signs in through an account service (every current hub), this record is managed there: the hub answers 410 `managed_by_org_plane` with the account service's URL, which this prints, and the command exits 1. It works as described only against an older hub that still issues its own tokens.

| Argument | Meaning |
|---|---|
| `PRINCIPAL_ID` | a `prn_` id |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet grants show prn_123
```

### fleet grants set

Replace a principal's grant with a document.

```text
fleet grants set PRINCIPAL_ID --file PATH|-
```

On a hub that signs in through an account service (every current hub), this record is managed there: the hub answers 410 `managed_by_org_plane` with the account service's URL, which this prints, and the command exits 1. It works as described only against an older hub that still issues its own tokens.

| Argument | Meaning |
|---|---|
| `PRINCIPAL_ID` | a `prn_` id |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--file PATH\|-` | string | — | Grant document, or - for stdin. **Required.** |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet grants set prn_123 --file grant.json
```

### fleet grants rm

Remove a principal's grant.

```text
fleet grants rm PRINCIPAL_ID
```

On a hub that signs in through an account service (every current hub), this record is managed there: the hub answers 410 `managed_by_org_plane` with the account service's URL, which this prints, and the command exits 1. It works as described only against an older hub that still issues its own tokens.

| Argument | Meaning |
|---|---|
| `PRINCIPAL_ID` | a `prn_` id |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet grants rm prn_123
```

## fleet users

People: list, show, ban, unban, role (older hubs).

```text
fleet users <list|show|ban|unban|role> ...
```

On a hub that signs in through an account service (every current hub), this record is managed there: the hub answers 410 `managed_by_org_plane` with the account service's URL, which this prints, and the command exits 1. It works as described only against an older hub that still issues its own tokens.

Subcommands: [`list`](#fleet-users-list), [`show`](#fleet-users-show), [`ban`](#fleet-users-ban), [`unban`](#fleet-users-unban), [`role`](#fleet-users-role).

`fleet users -h` prints:

```text
usage:
  fleet users list
  fleet users show ID
  fleet users ban ID --reason "why" [--expires RFC3339]
  fleet users unban ID
  fleet users role ID --role ROLE
```

**Needs:** A workspace admin's token. Anyone else is refused with 403.

**Exit status:** As below for each verb; with no verb, prints the usage and exits 2.

```sh
fleet users list
```

### fleet users list

Every account.

```text
fleet users list
```

On a hub that signs in through an account service (every current hub), this record is managed there: the hub answers 410 `managed_by_org_plane` with the account service's URL, which this prints, and the command exits 1. It works as described only against an older hub that still issues its own tokens.

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet users list
```

### fleet users show

One account.

```text
fleet users show ID
```

On a hub that signs in through an account service (every current hub), this record is managed there: the hub answers 410 `managed_by_org_plane` with the account service's URL, which this prints, and the command exits 1. It works as described only against an older hub that still issues its own tokens.

| Argument | Meaning |
|---|---|
| `ID` | the user's id |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet users show usr_123
```

### fleet users ban

Ban an account, with a recorded reason.

```text
fleet users ban ID --reason "why" [--expires RFC3339]
```

A reason is required: a ban nobody can review later is one the next person cannot lift with confidence. On a hub that signs in through an account service (every current hub), this record is managed there: the hub answers 410 `managed_by_org_plane` with the account service's URL, which this prints, and the command exits 1. It works as described only against an older hub that still issues its own tokens.

| Argument | Meaning |
|---|---|
| `ID` | the user's id |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--reason TEXT` | string | — | Why, recorded with the ban. **Required.** |
| `--expires RFC3339` | string | — | RFC3339 instant the ban lifts itself. |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet users ban usr_123 --reason "shared credentials" --expires 2026-12-01T00:00:00Z
```

### fleet users unban

Lift a ban.

```text
fleet users unban ID
```

On a hub that signs in through an account service (every current hub), this record is managed there: the hub answers 410 `managed_by_org_plane` with the account service's URL, which this prints, and the command exits 1. It works as described only against an older hub that still issues its own tokens.

| Argument | Meaning |
|---|---|
| `ID` | the user's id |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet users unban usr_123
```

### fleet users role

Set an account's role.

```text
fleet users role ID --role ROLE
```

On a hub that signs in through an account service (every current hub), this record is managed there: the hub answers 410 `managed_by_org_plane` with the account service's URL, which this prints, and the command exits 1. It works as described only against an older hub that still issues its own tokens.

| Argument | Meaning |
|---|---|
| `ID` | the user's id |

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--role ROLE` | string | — | The role to set. **Required.** |

**Needs:** A workspace admin's token. Anyone else is refused with 403.

```sh
fleet users role usr_123 --role admin
```

## fleet update

Replace this binary with the newest release.

```text
fleet update [--check] [--force]
```

Fetches the `agentpod-fleet` asset for this platform and verifies it against the release's `SHA256SUMS`. There is no service to restart: the next invocation is the new binary.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--check` | bool | `false` | Resolve and report current/latest version, no changes. |
| `--force` | bool | `false` | Update even when already on the latest version. |

**Needs:** Nothing from the hub. Network access to GitHub releases, and write access to the binary's own path.

**Exit status:** 0 when up to date, updated, or (with `--check`) reported. 1 when the release could not be fetched or verified.

```sh
fleet update --check
fleet update
```

## fleet skill

Print the skill that ships inside this binary.

```text
fleet skill
fleet skill install [--dir DIR] [--json]
```

Prints a `SKILL.md` for agents: what `fleet` is, how to sign in, every verb, and which verbs change shared state and so need an operator's say-so. It is written from this binary's own verbs and stamped with its version, and a test fails when a verb exists that it does not mention. Not to be confused with `fleet skills`, which manages skill artifacts on the fleet.

Subcommands: [`install`](#fleet-skill-install).

**Needs:** Nothing. Runs without a credential or a hub.

**Exit status:** 0. 2 for an unknown subverb.

```sh
fleet skill | less
```

### fleet skill install

Write the skill where an agent will find it.

```text
fleet skill install [--dir DIR] [--json]
```

Writes `DIR/agentpod-fleet/SKILL.md` atomically (a staged file in the same directory, then a rename) and prints the path. Running it again rewrites only that file. `DIR` defaults to `~/.claude/skills`. `fleet update` refreshes a copy at the default directory and never creates one.

| Flag | Type | Default | Meaning |
|---|---|---|---|
| `--dir DIR` | string | — | The skills directory to install under (default ~/.claude/skills). |
| `--json` | bool | `false` | Print the path written as JSON. |

**Needs:** Nothing. Runs without a credential or a hub.

**Exit status:** 0 once written. 1 when the file could not be written. 2 for a bad flag.

```sh
fleet skill install
fleet skill install --dir ./skills --json
```

## fleet version

Print the version and platform.

```text
fleet version
```

**Needs:** Nothing. Runs without a credential or a hub.

**Exit status:** 0.

```sh
fleet version   # agentpod-fleet v0.1.90 darwin/arm64
```

## fleet help

Print the verb list and how credentials work.

```text
fleet help
fleet -h
fleet
```

All three print the same text. A group's own usage is `fleet <verb> -h`; for verbs with flags, `fleet <verb> <subverb> -h` prints them with their defaults.

**Needs:** Nothing. Runs without a credential or a hub.

**Exit status:** 0.

```sh
fleet help
```
