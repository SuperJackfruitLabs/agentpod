// Package benchcoordinatorwire defines PROPOSED data, not an enabled broker verb
// or authority. Local paths, arguments, environments and capabilities are absent.
package benchcoordinatorwire

const Version = "agentpod.bench-coordinator.v1"
const MaxRequest = 64 << 10
const MaxResponse = 256 << 10

type Identity struct {
	TenantID           string `json:"tenant_id"`
	BoardID            string `json:"board_id"`
	CardID             string `json:"card_id"`
	StageID            string `json:"stage_id"`
	RunID              string `json:"run_id"`
	Epoch              uint64 `json:"epoch"`
	AgentID            string `json:"agent_id"`
	StationID          string `json:"station_id"`
	NodeID             string `json:"node_id"`
	AttemptID          string `json:"attempt_id"`
	ControlPrincipalID string `json:"control_principal_id"`
	// ControlGrantID is an opaque selected-authorization snapshot, NOT an issuer grant.
	ControlGrantID string `json:"control_grant_id"`
	PolicySHA256   string `json:"policy_sha256"`
}
type Target struct {
	TenantID                        string `json:"tenant_id"`
	BoardID                         string `json:"board_id"`
	AgentID                         string `json:"agent_id"`
	StationID                       string `json:"station_id"`
	NodeID                          string `json:"node_id"`
	HostID                          string `json:"host_id"`
	RegistrySHA256                  string `json:"registry_sha256"`
	CoordinatorImplementationSHA256 string `json:"coordinator_implementation_sha256"`
	ExecutionMode                   string `json:"execution_mode"`
	BenchProtocol                   string `json:"bench_protocol"`
	WorkerVersion                   string `json:"worker_version"`
	WorkerSHA256                    string `json:"worker_sha256"`
}
type Source struct {
	Name             string `json:"name"`
	RepositorySHA256 string `json:"repository_sha256"`
	TaskRef          string `json:"task_ref"`
	Commit           string `json:"commit"`
}
type Member struct {
	Name             string `json:"name"`
	RepositorySHA256 string `json:"repository_sha256"`
	TaskRef          string `json:"task_ref"`
	ObjectFormat     string `json:"object_format"`
	Commit           string `json:"commit"`
}
type CheckpointMember struct {
	Name   string `json:"name"`
	Commit string `json:"commit"`
}
type Checkpoint struct {
	GenerationID   string             `json:"generation_id"`
	ManifestSHA256 string             `json:"manifest_sha256"`
	Members        []CheckpointMember `json:"members"`
	Seal           string             `json:"seal"`
	PreviousSeal   string             `json:"previous_seal,omitempty"`
}
type Operation struct {
	Step           string `json:"step"`
	RequestSHA256  string `json:"request_sha256"`
	BodySHA256     string `json:"body_sha256"`
	ResponseSHA256 string `json:"response_sha256"`
	HTTPStatus     int    `json:"http_status"`
	Phase          string `json:"phase"`
}

// SourceBinding field order matches the private observed projection. Its digest
// identifies exact data; it is neither a signature nor a fence/admission proof.
type SourceBinding struct {
	Identity      Identity    `json:"identity"`
	HostID        string      `json:"host_id"`
	BenchKey      string      `json:"bench_key"`
	BenchID       string      `json:"bench_id"`
	Sources       []Source    `json:"sources"`
	Members       []Member    `json:"members"`
	Checkpoint    Checkpoint  `json:"checkpoint"`
	Operations    []Operation `json:"operations"`
	RequestSHA256 string      `json:"request_sha256"`
	BodySHA256    string      `json:"body_sha256"`
	ContextSHA256 string      `json:"context_sha256"`
	WorkerSHA256  string      `json:"worker_sha256"`
}
type Prepared struct {
	Binding              SourceBinding `json:"binding"`
	BindingSHA256        string        `json:"binding_sha256"`
	RequestID            string        `json:"request_id"`
	CheckpointRepository string        `json:"checkpoint_repository"`
	SourceRequestSHA256  string        `json:"source_request_sha256"`
}
type Service struct {
	RequestID          string   `json:"request_id"`
	RequestSHA256      string   `json:"request_sha256"`
	BodySHA256         string   `json:"body_sha256"`
	ResponseSHA256     string   `json:"response_sha256"`
	WorkerResultSHA256 string   `json:"worker_result_sha256"`
	ExecutionID        string   `json:"execution_id"`
	Stopped            bool     `json:"stopped"`
	Released           bool     `json:"released"`
	Checkpoints        []Source `json:"checkpoints"`
	Kind               string   `json:"kind"`
	GenerationID       string   `json:"generation_id"`
	SealCommit         string   `json:"seal_commit"`
	ManifestSHA256     string   `json:"manifest_sha256"`
}
type WorkerBinding struct {
	BoardID string `json:"board_id"`
	CardID  string `json:"card_id"`
	RunID   string `json:"run_id"`
	Epoch   uint64 `json:"epoch"`
}
type WorkerResult struct {
	Version string        `json:"version"`
	Binding WorkerBinding `json:"binding"`
	Outcome string        `json:"outcome"`
	// Handoff is untrusted child text, including any URLs; never source evidence.
	Handoff map[string]string `json:"handoff"`
}
type Completion struct {
	Source              Prepared     `json:"source"`
	Service             Service      `json:"service"`
	Task                WorkerResult `json:"task"`
	SourceRequestSHA256 string       `json:"source_request_sha256"`
	SourceReceiptSHA256 string       `json:"source_receipt_sha256"`
}
type Receipt struct {
	RunID        string `json:"run_id"`
	Epoch        uint64 `json:"epoch"`
	SourceDigest string `json:"source_digest"`
	AdmittedAt   uint64 `json:"admitted_at"`
}
type Task struct {
	ProfileID      string `json:"profile_id"`
	Prompt         string `json:"prompt"`
	TimeoutSeconds uint64 `json:"timeout_seconds"`
	RepositoryName string `json:"repository_name,omitempty"`
	// RepositoryNames is a card's choice of the profile's repositories, for a
	// stage whose cards choose: sorted, unique, holding RepositoryName. Empty
	// means every repository of the profile.
	RepositoryNames []string `json:"repository_names,omitempty"`
	// ChecksOnly is a checks-only stage's prepare: the agent gets its own
	// copy of the card's bench, recovered from the writer's last confirmed
	// checkpoint, and the writer's checkpoint settles unchanged. Only true is
	// sent; absent is every other stage's prepare, byte for byte.
	ChecksOnly *bool `json:"checks_only,omitempty"`
}

// Report is a remote agent's account of its turn, as the hub sends it to
// finish: untrusted text, like a worker's handoff. Its canonical bytes are
// what the completion's worker result digest names.
type Report struct {
	Handoff map[string]string `json:"handoff"`
	Outcome string            `json:"outcome"`
}

// RemoteCredential is a writer certificate for the agent's own public key and
// what its SSH client needs to use it. It is public; it never carries the
// lease token or a private key.
type RemoteCredential struct {
	Certificate        string `json:"certificate"`
	User               string `json:"user"`
	Address            string `json:"address"`
	HostKey            string `json:"host_key"`
	HostKeyFingerprint string `json:"host_key_fingerprint"`
	LeaseID            string `json:"lease_id"`
	Generation         uint64 `json:"generation"`
	ValidBefore        string `json:"valid_before"`
	WorkingDirectory   string `json:"working_directory"`
}

type Request struct {
	Version       string    `json:"version"`
	Operation     string    `json:"operation"`
	TenantID      string    `json:"tenant_id,omitempty"`
	BoardID       string    `json:"board_id,omitempty"`
	StationID     string    `json:"station_id,omitempty"`
	Identity      *Identity `json:"identity,omitempty"`
	Target        *Target   `json:"target,omitempty"`
	Task          *Task     `json:"task,omitempty"`
	BindingSHA256 string    `json:"binding_sha256,omitempty"`
	SourceReceipt *Receipt  `json:"source_receipt,omitempty"`
	// PublicKey is the remote agent's OpenSSH public key line (attach).
	PublicKey string `json:"public_key,omitempty"`
	// Report is the remote agent's report (finish).
	Report *Report `json:"report,omitempty"`
}

// Detail says why a refused (or parked) attempt is as it is, in the bench's
// own words. It never changes what the state and code mean.
type Detail struct {
	// Message is SuperBench's own refusal text: at most 256 UTF-8 bytes, no
	// control characters.
	Message string `json:"message,omitempty"`
	// Lease is "held" when the attempt's own lease is still held because
	// SuperBench refused its release: an operator must reconcile the bench.
	Lease string `json:"lease,omitempty"`
	// Task is the worker's own reason the task failed (for example a model
	// provider's status), when its failed run said one: the same bounds as
	// Message. It is never SuperBench's text.
	Task string `json:"task,omitempty"`
}

type Response struct {
	Version    string      `json:"version"`
	Operation  string      `json:"operation"`
	State      string      `json:"state"`
	Code       string      `json:"code,omitempty"`
	Detail     *Detail     `json:"detail,omitempty"`
	Identity   *Identity   `json:"identity,omitempty"`
	Target     *Target     `json:"target,omitempty"`
	Source     *Prepared   `json:"source,omitempty"`
	Completion *Completion `json:"completion,omitempty"`
	// Credential answers an attach.
	Credential *RemoteCredential `json:"credential,omitempty"`
	// Discard answers a discard: what SuperBench removed and kept.
	Discard *Discard `json:"discard,omitempty"`
}

// Discard is what a discard removed and kept: SuperBench's retained discard
// id and, per member in name order, how many paths it removed, the first of
// them (at most five) and whether the member's HEAD had moved past its
// checkpoint. Never a path on the host.
type Discard struct {
	ID      string          `json:"id"`
	Members []DiscardMember `json:"members"`
}

// DiscardMember is one member's part of a discard.
type DiscardMember struct {
	Name       string   `json:"name"`
	Paths      uint64   `json:"paths"`
	FirstPaths []string `json:"first_paths"`
	Committed  bool     `json:"committed"`
}
