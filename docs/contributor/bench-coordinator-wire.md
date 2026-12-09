# Proposed dedicated checkpoint coordinator wire

Status: **proposed, disabled**. These strict TypeScript schemas and
standard-library Go parsers are an owner-first checkpoint for a future dedicated
adapter. The explicit `bench.coordinator` verb is registered in the owner's
strict parameter/result schema tables. No installed handler, station capability,
heartbeat readiness, service grant, deployment setting or board policy is enabled.
Use the existing authenticated gateway/broker request and response envelope; the
objects here are its proposed inner data. An unknown operation/version refuses.
It never falls back to ACP, Salaam or an ordinary agent command.

The accepted 2026-11-14 SuperBench lifecycle decision permits opt-in host-local
Unix service consumption. The 2026-11-15 coordinator-grant and operation-bound
cancellation decisions remain proposals. This extension does not accept those
agreements or create another audience/issuer. Linux `linux-cgroup-v2` is the only
proposed mode here; it does not fulfill native laptop preparation, and neither a
mode string nor a SHA proves that containment was configured or succeeded.

## Boundary and identity

`agentpod.bench-coordinator.v1` distinguishes the proposed adapter data version
from `superbench.v2` (the bench protocol), the packaged worker version/digest,
and the coordinator implementation digest. A target also pins the selected
node, authoritative host and trusted registry revision. Actual ready answers
must come from an authenticated current node after verifying that installed
implementation, worker, registry and common control pair. Merely parsing a
ready object never advertises readiness or creates authority.

Owned operations bind tenant, board, card, stage, run, epoch, executor, station,
node, attempt, policy and selected control identity. `control_grant_id` preserves
the private observation's historical field name: it is an opaque local
selected-authorization snapshot, **not an issuer grant identity**. The real
adapter must derive this snapshot from the actual selected authorization; a
caller-provided identifier or digest cannot certify it. Reporter service
credentials remain in the Hub and never enter node DTOs, worker context,
harness configuration, environment or child-readable files.

A prepare request selects a local trusted task profile and bounded prompt;
trusted node configuration resolves executable, arguments, paths, repository
URLs and environment. None of those private values, continuation tokens,
`SourceSpec`, `Plan`, journal evidence, raw replies or private errors are wire
fields. The exact current claim/policy/issuer/control pair must be independently
checked before effects and again after each relevant await. Stale/superseded
owners cannot stop, clear or adopt replacement work.

## Observations and source admission

The prepared observation contains the exact private `SourceBinding` with its
existing Go-struct JSON field order. `binding_sha256` hashes those bytes. All
binding strings are ASCII, so the declared TypeScript projection and Go
`json.Marshal` agree without a new canonicalization algorithm. The shared corpus
contains canonical bytes and their hash; neither is an attestation.

`request_id` and `checkpoint_repository` are wrapper fields obtained only from
the exact `SourceSpec` whose digest the coordinator's Binding method compared
with its durable reservation. They do not alter the private binding or its
hash. The complete sorted member vectors, immutable card branches, coordinator
format, observed source steps, exact run request and worker context are joined
rather than inferred from current repository tips or an unrelated current row.

An execute request carries the retained source admission receipt and exact
prepared binding digest. The real AdmissionGate must verify the receipt against
the authenticated service's stored **exact source**, fresh claim/epoch/policy,
reporter and control selection. Structural run/epoch/digest checks alone do not
prove that a receipt admits this source. The owner source-only service route is
itself proposed/default-off and must be available before wiring this crossing.

A completion wraps the observed source, final service observation, and strict
worker result. The private accessor must reparse actual durable replies and raw
worker bytes under its journal lock and compare the saved immutable proposal.
`worker_result_sha256` hashes those original raw bytes, not a newly serialized
worker object. The parser checks all publicly representable joins and complete
vectors. `stopped`/`released` booleans are observations, never byte-level proof
of a process fence, lease release, board settlement or accepted attestation.
Handoff is bounded **untrusted child text**, including any URLs; it is not
repository evidence or a claim that secrets cannot occur in child output.

## Limits, refusal and recovery

Request and response parsers enforce 64 KiB and 256 KiB of actual serialized
UTF-8 bytes respectively, including the entire vectors and worker result.
Worker result JSON is also bounded to 64 KiB. Strict lexical parsing refuses
malformed UTF-8, isolated surrogate escapes, duplicate decoded keys, nulls,
ambiguous numeric lexemes, unsafe integers, excess depth and trailing data.
Known inner fields are closed. Transport adapters must enforce frame bounds
before allocation and map filesystem/context/internal errors to the closed
refusal codes; they must never forward `err.Error()`, payloads or capabilities.

`unknown`, `pending` and `superseded` are cap-free states and confer no right to
redispatch or adopt another owner. Same-run status can return preserved exact
observations only after current or explicitly historical disclosure
authorization. Lost replies require reconciliation, not a fresh request ID or
rerun. Same-SHA completions remain structurally valid; administrator policy must
separately admit them. No operation-bound cross-RPC cancellation endpoint or
uncertain-growth repair is implemented by these DTOs. Until independently
verified cancellation, current/authenticated gates, transport, actual source
admission and immutable settlement are integrated, the DX pilot stays disabled.

## Fresh Node-to-Hub authority

The proposed `agentpod.bench-coordinator-current.v1` lookup uses
`POST /api/nodes/:nodeId/bench-coordinator/current`. Its authenticated identity is
the existing enrollment credential. The origin comes only from trusted node
installation configuration; a broker payload cannot choose an endpoint. This
credential remains in the node process and never enters a worker context.

The request names an exact retained attempt, profile, identity and target with
a fresh 128-bit nonce. Execution additionally binds the prepared binding and
source admission digests and the exact retained execute request bytes. Every phase
also binds the exact retained prepare request bytes. The server must verify its retained request, installed
profile, current station/occupancy/workspace, issuer control pair and actual
current SuperPipeline ownership after awaited reads. Before source admission it
checks the original pending claim; afterward it also checks the service's stored
source. A generic callback, reflected request, node-online flag or receipt hash
cannot supply this decision.

The bounded response joins the nonce and SHA-256 of the exact raw request, has
a lifetime of at most five seconds, and requires `Cache-Control: no-store`.
Future, expired, foreign and replayed decisions refuse. A valid refusal, lost
response or timeout parks the attempt and proves no process fence or release.
The Node HTTP adapter verifies this transport boundary. The default-off Hub route
uses actual enrolled-node authentication and retained database/issuer/source
lookups. The optional Node configuration `proposedCheckpointRegistry` constructs
the dedicated handler from a physical private local registry; empty keeps it
disabled. An invalid explicit pin refuses the verb before generic dispatch.
No configuration or heartbeat capability is supplied by this change.

The registry pins exact installed coordinator and worker bytes separately from
the bench protocol. Trusted local profiles supply clone identities, commands and
an explicit environment allowlist; broker payloads cannot supply them. The
private adapter intent retains the exact prepare body and resolved source/task
before effects, then marks at-most-once preparation and execution handoffs.
Missing/corrupt source metadata never permits a new Create decision. Status
recovers only the exact full-identity saved source spec and does not launch work.
Canonical request/receipt digests come from the actual saved private exchanges;
the existing raw/body hashes retain their original meanings.

The dedicated handler requires Linux managed host status. This does not provide
native laptop preparation. These are trusted same-user commands, not a new
same-UID isolation boundary. Real authenticated Hub/Node/service integration,
complete report port wiring, cancellation reconciliation, contract acceptance
and operator provisioning remain rollout gates. A cancellation response alone
is never a fence or release proof.

## Remote launch: `attach`, `finish` and `discard`

A profile with launch `remote-v1` binds no run. After source admission the bench host's node answers
two more operations. Neither carries a lease token, a private key or a path. Both bind the selectors
(`tenant_id`, `board_id`, `station_id`, which must equal the identity's), the identity, the target
and the prepared `binding_sha256`.

- **`attach`** carries the remote agent's own `public_key`: one OpenSSH line, at most 8 KiB, no
  control characters.
  - The node asks benchd for a writer certificate for that key on the record's lease, and answers
    `state: "attached"` with a `credential`. The credential holds the `certificate` (ed25519 or
    ecdsa-nistp256), the bench principal `user`, the remote `address`, the pinned `host_key` and its
    fingerprint, `lease_id`, `generation`, `valid_before`, and the session's `working_directory`.
  - Sent again with the same key, it renews the certificate; a different key is refused. The
    record keeps only the key's fingerprint and benchd's remote execution ID.
  - An attach is refused while a finish is in flight, and after the record ended.
- **`finish`** carries the agent's `report`: `{handoff, outcome: "complete"}`, with the handoff's
  canonical bytes at most 32 KiB.
  - The node journals the report, checkpoints the bench (benchd fences every session first), stops
    and releases the lease, and answers `completed`.
  - The completion's `worker_result_sha256` is the digest of the canonical report bytes. Its
    `execution_id` is benchd's remote execution on the lease, and its `kind` is `grouped-v2`.
  - A tree with uncommitted or untracked files is refused `dirty`, with SuperBench's message in
    `detail`. The lease stays held, and the same record may attach again and finish.
  - A finish whose reply was lost is safe to send again: a completed record answers its completion.
  - A checks-only record (prepare `task.checks_only: true`, node capability
    `bench.remote.checks-only`) checkpoints its own copy of the bench, releases and reclaims it,
    then checkpoints and releases the card's bench unchanged. A copy whose members moved past its
    baseline is refused `committed`, with the members named in `detail`.
- **`discard`** (node capability `bench.remote.discard`) carries nothing beyond the selectors,
  identity, target and binding. The node sends SuperBench's `discard` for the agent's workspace (the
  card's bench, or the checks-only copy) with the record's token and one request id, and answers
  `state: "discarded"` with `discard`: SuperBench's retained `id` and, per member in name order,
  `paths`, up to five `first_paths` and `committed` (its HEAD had moved past the checkpoint). The
  directory SuperBench kept them in stays on the host. The lease stays held for the finish.
  - `unsupported`: SuperBench predates discard. `conflict`: one of its preconditions, with its
    words in `detail`. `in_doubt`: it did not finish; its words name what it kept.
  - A discard whose reply was lost is safe to send again: the node answers its journaled reply, and
    SuperBench answers the same request id from its receipt.

The node's current check for each names `phase` `attach`, `finish` or `discard`, the binding, and the
SHA-256 of the node's own exact request bytes in `execute_request_sha256`. There is no
`source_digest`, because neither operation has a source receipt. `execute` and its checks are
unchanged.

A `status` for a remote record reports `detail.lease: "held"` when the record ended but SuperBench
refused its release: a dirty tree the node will not discard, or a lease it cannot release. See
`bench-checkpoint-reporting.md`, "Remote stages".

## Conformance

`src/fixtures/bench-coordinator-v1.json` is shared directly by Bun and Go tests.
It covers ordinary refusals, prepared and completed grouped observations,
identity/vector/digest substitution, lexical ambiguity and private field
injection. Required checks are the actual contract CI tests and generated-Go
fixture check, plus the node-agent vet/race/build and quality ratchets for its
additive parser package. No existing accepted v1/v2 fixture bytes are changed.
