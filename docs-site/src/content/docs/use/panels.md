---
title: What you can do to a station
description: The panels — files, logs, terminal, config, health, lifecycle, cleanup, changesets, skills, timeline, approval rules, voice and activity — and what each one requires.
---

Open an adopted station in the console and we show you the panels that station declares it can
support. You do not get a panel for an undeclared capability; which panels appear depends on what
the station says it can do.

## Capability gating

Several operations are gated on a capability the station declares:

| Capability | Gates |
|---|---|
| `fs.write` | Writing to the filesystem |
| `terminal` | The interactive shell |
| `lifecycle` | Start, stop, restart |
| `cleanup` | Planning and applying a disk reclaim |
| `changeset` | Reading the working-tree diff |
| `skills.inventory` | Reading what skills the station has |

A request for a capability the station has not declared is refused **at the hub, without
contacting the node**. Other reads are not gated this way: files, logs, config and health are
available wherever the station supports them. Two reads are: the changeset and the skill
inventory.

### The node's owner decides the terminal and file writes

Two of these are also settings in the node's own config file
(`~/.config/agentpod-node/config.json`, or `/root/.config/agentpod-node/config.json` for a
system-wide install), which only someone on that machine can change:

| Setting | Allows | Capability |
|---|---|---|
| `"terminal"` | Opening a shell on the host | `terminal` |
| `"fileWrites"` | Writing, creating, moving and deleting files in a station's workspace | `fs.write` |

Left unset, both are **on for a node that runs as an ordinary user and off for a node that runs
as root** (a system-wide Linux install), because there a shell or a file write from the hub is
root on the machine. An explicit `true` or `false` always wins. To allow both on a root node, add
`"terminal": true, "fileWrites": true` to the config and run `apn restart`.

While a setting is off the node does not declare the capability, so the console does not offer
the terminal or file editing and the hub refuses the request. A request that reaches the node
anyway is refused there with `terminal_disabled` or `file_writes_disabled`. Reading files, logs,
health, lifecycle and chat are not affected.

## Files

Browse the tree, preview a file, jump straight to a path with quick-open, and edit where
`fs.write` is declared.

Under the hood these are the node's own verbs — `fs.list`, `fs.read`, `fs.write`,
`fs.mkdir`, `fs.move`, `fs.delete` — executed on the host by the local agent, never by the
hub reaching in.

## Logs

Tail the harness's logs live. The node knows where each harness keeps them, because the
descriptor for that harness knows.

## Terminal

A real interactive shell on the host, brokered through the hub. Requires the `terminal`
capability.

## Config

Read and edit the harness's own configuration file, in place and in its own format —
AgentPod does not convert it to something else and hand it back.

## Health

What the station reports about itself, asked live. The console shows this next to the
node's own online/offline state, which is a different question: a node can be perfectly
online while a station on it is not.

## Lifecycle

`start`, `stop`, `restart`. Requires the `lifecycle` capability.

Every lifecycle action is written to the audit trail **before** it is dispatched, not
after. An action that is attempted and fails still leaves a record — an audit log that only
lists successes is one that hides exactly the events you most need.

The response is the station's health *after* the action, so you can see the result rather
than assume it.

## Cleanup

Two steps, deliberately:

```
POST /api/stations/:id/cleanup/plan     what would be removed, and how much it frees
POST /api/stations/:id/cleanup/apply    do it
```

The plan is shown to you first. Nothing on disk is touched until you apply it. Requires the
`cleanup` capability.

That leaves you with an exact reclaim plan to review before a single file is removed.

## Changesets

What the agent has actually changed in its working tree — `status` for the summary, `diff`
for the detail. Requires the `changeset` capability.

A node advertises `changeset` only for a station whose workspace is a **git repository**.
A newly provisioned runtime's `/workspace` is an empty directory, so it has no Changes
panel, and `fleet station changeset` is refused with 403 and "its workspace is not a git
repository". That is the design, not a fault: clone or `git init` into the workspace, and
the hub picks the capability up the next time the station is adopted or its node
reconnects.

This is the panel for the question "what has this thing been doing", answered from the
files rather than from what the agent says about itself.

## Activity

The audit trail for the station: what was done, when, and by which principal.

## Chat

Where a station has a chat identity, talking to the agent is messaging it. See
[Stations](/use/stations/#matrix-identity) for the two identity modes, and
[Talking to an agent in a room](/use/rooms/) for what else arrives there.

### A session's own page

Every agent session has an address in the console: `/sessions/<session id>` shows it on its
station, with its status, a pending permission you can answer, and links to the agent and its
node; `/sessions/<session id>/transcript` is the whole conversation, every tool call included, to
read. The address names only the session. The console works out the station and node after you
sign in, and only for the session's owner: a session is its owner's, a workspace admin's
included, so anyone else, like an id that does not exist, is told it is not there. A visit while
signed out goes through sign-in and comes back to the same address.

```
GET /api/acp/sessions/:sessionId                        the session, its station and its node
GET /api/acp/sessions/:sessionId/events?after=&limit=   its stored events, in seq order (up to 1000 a page)
```

Both answer 404 for a session that is not yours, in the workspace you are signed in to.

## Skills

What this station actually has (`POST /api/stations/:id/skills/inventory`, which needs the
`skills.inventory` capability), and the review screen for installing something. Present, eligible
and loaded are reported as separate observations rather than inferred from each other — see
[Managed skills](/use/skills/).

## Timeline

On a **Salaam** station, the board runs it has driven, newest first (up to 20). Open one for its
checkpoints, which Salaam derives from the run's own recorded writes, and open a checkpoint for
what restoring it would change.

```
GET  /api/stations/:id/timeline
GET  /api/stations/:id/timeline/:sessionId/checkpoints
GET  /api/stations/:id/timeline/:sessionId/checkpoints/:checkpointId/diff
POST /api/stations/:id/timeline/:sessionId/checkpoints/:checkpointId/restore   {restoreDigest}
```

Restore is a workspace owner's or admin's, and only for a run that has **ended**: never automatic,
never while it runs. The request carries the digest the diff showed, and Salaam refuses any other,
so the approval binds that checkpoint, the current tree and every file change. It restores files
only; nothing re-runs afterwards. Reading a diff carries file contents off the station, so it is
written to the audit trail; listing is not.

## Approval rules

On a **Salaam** station's settings, one standing rule: **Always allow workspace writes**. With it
on, board work by the station's agent writes files in its workspace without asking each time.
Deletes, hidden files, commands and network still ask.

```
GET    /api/stations/:id/approval-rules             the live rules (any workspace member)
POST   /api/stations/:id/approval-rules             {"scope": "workspace-write"}
DELETE /api/stations/:id/approval-rules/:ruleId
```

Setting and revoking are a workspace owner's or admin's. A rule belongs to the station's current
agent, so a station with no agent cannot have one (409), and setting it twice returns the rule that
is already live. A revocation reaches a run in flight at its next lease renewal.

## Plugins

Harness plugins on this station, and reviewed changes to them: the node plans, you read the plan,
and the apply sends the digest you reviewed. Nothing here restarts the station.

## Voice notes and voice replies

Two sections, each offering *inherit*, *off*, or settings of its own, over the hub-wide defaults in
**Admin → Transcription** and **Admin → Speech**. The voice-replies section also shows which voice
this station was assigned, and lets the owner pick another. See [Voice notes](/use/voice/).

## Git identity

What this station can push to a forge as, if anything. Push access is granted per station and never
by adopting one — most stations never touch git, and a key for every station is an account nobody
uses and a key nobody revokes.

The keypair is generated **on the node**; the private half never leaves it and the hub holds no
secret. Granted and revoked with `fleet stations grant-push` / `revoke-push`.

## Posture

A banner surfaces exposure problems found on the host — the same checks
[`apn scan`](/use/scan/) runs locally.

## Next

- [Attaching an editor](/use/acp/) — your own editor against a remote station
- [Managed skills](/use/skills/) — the review model behind the Skills panel
- [Talking to an agent in a room](/use/rooms/) — the other half of a station
- [Checking for exposure](/use/scan/)
