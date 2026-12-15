package benchremote

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchworkspace"
)

const (
	fakeCommitA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	fakeCommitB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	fakeCommitE = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
	fakeToken   = "66666666666666666666666666666666"
	benchID     = "11111111111111111111111111111111"
	copyToken   = "77777777777777777777777777777777"
	copyBenchID = "99999999999999999999999999999999"
	discardID   = "0123456789abcdef0123456789abcdef"
)

// fakeBenchd is a scripted benchd on a real Unix socket. The workspace route
// speaks SuperBench v2 replies; the remote routes replay the vendored treaty
// corpus's own reply bytes. A certificate request is admitted only with the
// lease's own token, and opens (or keeps) the lease's remote execution, as
// benchd's grant does. A checkpoint, stop or release fences it.
// sentRequest is one operation request benchd parsed, with its exact bytes.
type sentRequest struct {
	request benchworkspace.Request
	raw     []byte
}

type fakeBenchd struct {
	requests         []sentRequest
	mu               sync.Mutex
	t                *testing.T
	key              string
	holder           string
	leased           bool
	stopped          bool
	execution        string // the lease's live remote execution, "" when none
	nextExec         int
	dirty            bool // a checkpoint (and a release) finds uncommitted files
	committed        bool // the agent committed since the last checkpoint: a release refuses until one is taken
	pending          bool // a checkpoint was refused part way and left pending
	refuseCheckpoint bool // every checkpoint is refused, for a reason that is not a dirty tree
	ops              []string
	keys             []string // public keys benchd was asked to sign
	issued           []byte   // the corpus's issued-certificate reply
	receipts         map[string][]byte
	execKey          string // the workspace the live remote execution is on
	// discard is how this benchd answers a discard: "" does it, "old" predates
	// it, "conflict" refuses a precondition, "doubt" did not finish.
	discard string
	// unchanged keeps the bench's checkpoints at its baseline (nobody works in it).
	unchanged bool
	// A checks-only record's copy of the bench (copy.go).
	copyKey       string
	copyLeased    bool
	copyStopped   bool
	copyDirty     bool // the copy's tree holds uncommitted files
	copyMoved     bool // the agent committed in the copy
	copyReclaimed bool
	copyRefused   bool // every release of the copy is refused, for a reason that is not its tree
}

func newFakeBenchd(t *testing.T, key string) (*fakeBenchd, *benchworkspace.Client) {
	t.Helper()
	var corpus struct {
		Response struct {
			Valid map[string]json.RawMessage
		}
	}
	raw, err := os.ReadFile("../benchworkspace/testdata/remote-credentials.json")
	if err != nil || json.Unmarshal(raw, &corpus) != nil || corpus.Response.Valid["issued"] == nil {
		t.Fatal("remote corpus unreadable", err)
	}
	f := &fakeBenchd{t: t, key: key, issued: corpus.Response.Valid["issued"], receipts: map[string][]byte{}}
	dir, err := os.MkdirTemp("/tmp", "br-")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "s")
	l, err := (&net.ListenConfig{}).Listen(t.Context(), "unix", path)
	if err != nil {
		os.RemoveAll(dir)
		t.Fatal(err)
	}
	s := &http.Server{Handler: http.HandlerFunc(f.serve), ReadHeaderTimeout: time.Second}
	done := make(chan error, 1)
	go func() { done <- s.Serve(l) }()
	client, err := benchworkspace.NewClient(path, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		client.Close()
		_ = s.Close()
		if err := <-done; !errors.Is(err, http.ErrServerClosed) {
			t.Error("fake benchd did not stop cleanly", err)
		}
		_ = os.RemoveAll(dir)
	})
	return f, client
}

func (f *fakeBenchd) count(op string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.countLocked(op)
}

func (f *fakeBenchd) countLocked(op string) int {
	n := 0
	for _, o := range f.ops {
		if o == op {
			n++
		}
	}
	return n
}

// sequence is every operation after the first n, in order.
func (f *fakeBenchd) sequence(n int) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.ops[n:]...)
}

// restart is a benchd restart: the next certificate opens a new execution.
func (f *fakeBenchd) restart() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.execution = ""
}

func (f *fakeBenchd) workspace(held bool, generation string, commits ...string) benchworkspace.Workspace {
	w := benchworkspace.Workspace{Key: f.key, BenchID: benchID, Phase: "ready", MemberCount: 2, CheckpointRepository: "a", ReadyForAcquisition: !held, QuotaBytes: 1 << 30, QuotaInodes: 1 << 20,
		Checkpoint: &benchworkspace.Checkpoint{GenerationID: generation, ManifestSHA256: strings.Repeat("c", 64), Members: []benchworkspace.Commit{{Name: "a", Commit: commits[0]}, {Name: "b", Commit: commits[1]}}, Seal: commits[0]}}
	if held {
		w.Lease = &benchworkspace.LeaseSummary{Holder: f.holder, Mode: "cooperative", StopRequested: f.stopped}
	}
	if f.pending {
		w.Pending = &benchworkspace.Pending{GenerationID: strings.Repeat("5", 32), ManifestSHA256: strings.Repeat("d", 64), Members: w.Checkpoint.Members}
	}
	return w
}

func reply(w http.ResponseWriter, status int, body []byte) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func envelope(op, requestID string, ok bool, result any, code, message string) []byte {
	m := map[string]any{"version": benchworkspace.Version, "ok": ok}
	if op != "" {
		m["operation"] = op // benchd omits it on a request it could not read
	}
	if requestID != "" {
		m["request_id"] = requestID
	}
	if result != nil {
		m["result"] = result
	}
	if code != "" {
		m["error"] = map[string]string{"code": code, "message": message}
	}
	raw, _ := json.Marshal(m)
	return raw
}

func (f *fakeBenchd) serve(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	defer f.mu.Unlock()
	switch r.URL.Path {
	case benchworkspace.PathRemoteCredentials:
		f.ops = append(f.ops, "credential")
		var req struct {
			Key        string `json:"key"`
			LeaseToken string `json:"lease_token"`
			PublicKey  string `json:"public_key"`
		}
		_ = json.Unmarshal(raw, &req)
		bench := f.leased && req.LeaseToken == fakeToken && req.Key == f.key
		copied := f.copyLeased && req.LeaseToken == copyToken && req.Key == f.copyKey && f.copyKey != ""
		if !bench && !copied {
			reply(w, 403, []byte(`{"version":"superbench.remote.v1","operation":"writer_certificate","ok":false,"error":{"code":"forbidden","message":"lease token does not own the workspace lease"}}`))
			return
		}
		f.keys = append(f.keys, req.PublicKey)
		if f.execKey != req.Key {
			f.execution, f.execKey = "", req.Key
		}
		if f.execution == "" {
			f.nextExec++
			f.execution = fmt.Sprintf("%032x", 0xe0+f.nextExec)
		}
		reply(w, 200, f.issued)
		return
	case benchworkspace.PathRemoteStatus:
		f.ops = append(f.ops, "remote_status")
		remote := []map[string]any{}
		if f.execution != "" {
			key := f.execKey
			if key == "" {
				key = f.key
			}
			remote = append(remote, map[string]any{"key": key, "bench_id": benchID, "holder": f.holder, "lease_id": strings.Repeat("2", 32), "execution_id": f.execution, "generation": 3})
		}
		body, _ := json.Marshal(map[string]any{"version": "superbench.remote.v1", "operation": "remote_status", "ok": true,
			"result": map[string]any{"address": "10.0.0.5:2222", "host_key_fingerprint": "SHA256:abc", "remote": remote, "certificates": []any{}, "sessions": []any{}}})
		reply(w, 200, body)
		return
	case benchworkspace.PathReceipts:
		f.ops = append(f.ops, "lookup")
		var lookup benchworkspace.ReceiptLookupRequest
		_ = json.Unmarshal(raw, &lookup)
		result := benchworkspace.ReceiptLookupResult{TargetRequestID: lookup.TargetRequestID, TargetDigest: lookup.TargetDigest, State: "absent"}
		body, _ := json.Marshal(benchworkspace.ReceiptLookupResponse{Version: benchworkspace.Version, Operation: "receipt_lookup", OK: true, Result: &result})
		reply(w, 200, body)
		return
	case benchworkspace.PathOperations:
	default:
		f.t.Errorf("unexpected path %s", r.URL.Path)
		reply(w, 404, []byte(`{}`))
		return
	}
	request, err := benchworkspace.Parse(raw)
	if err != nil {
		reply(w, 400, envelope("", "", false, nil, "invalid_request", "invalid"))
		return
	}
	f.requests = append(f.requests, sentRequest{request, append([]byte(nil), raw...)})
	op := request.Operation
	if f.copyKey != "" && request.Key == f.copyKey {
		f.serveCopy(w, request)
		return
	}
	f.ops = append(f.ops, op)
	if body, ok := f.receipts[request.RequestID]; ok && request.RequestID != "" {
		reply(w, 200, body)
		return
	}
	owned := f.leased && request.LeaseToken == fakeToken
	switch op {
	case "status":
		inv := map[string]any{"benches": []any{benchworkspace.WorkspaceInventory{Workspace: f.workspace(f.leased, strings.Repeat("2", 32), fakeCommitA, fakeCommitB), Kind: "workspace",
			Members: []benchworkspace.Member{{Name: "a", Branch: "card/x", Base: "main", ObjectFormat: "sha1", SourceCommit: fakeCommitA}, {Name: "b", Branch: "card/x", Base: "main", ObjectFormat: "sha1", SourceCommit: fakeCommitB}}}}}
		reply(w, 200, envelope(op, "", true, inv, "", ""))
	case "lease":
		if f.leased {
			reply(w, 409, envelope(op, request.RequestID, false, nil, "conflict", "workspace state conflicts with this operation"))
			return
		}
		f.leased, f.holder, f.stopped = true, request.Holder, false
		m := benchworkspace.Mutation{Workspace: f.workspace(true, strings.Repeat("2", 32), fakeCommitA, fakeCommitB), Grant: &benchworkspace.Grant{LeaseToken: fakeToken}, RootPath: "/data/benches/" + f.key}
		body := envelope(op, request.RequestID, true, m, "", "")
		f.receipts[request.RequestID] = body
		reply(w, 200, body)
	case "checkpoint", "stop", "release":
		if !owned {
			reply(w, 409, envelope(op, "", false, nil, "conflict", "workspace state conflicts with this operation"))
			return
		}
		f.execution = "" // benchd fences the remote execution before it looks
		if op == "checkpoint" && f.refuseCheckpoint {
			reply(w, 409, envelope(op, "", false, nil, "conflict", "workspace state conflicts with this operation"))
			return
		}
		if op == "checkpoint" && f.stopped {
			// As benchd does: a stopped lease's payload Git is refused, and the checkpoint is left pending.
			f.pending = true
			reply(w, 500, envelope(op, "", false, nil, "operation_failed", "registered payload Git refused"))
			return
		}
		if op == "checkpoint" && f.dirty {
			reply(w, 409, envelope(op, "", false, nil, "conflict", "workspace has uncommitted or untracked files; commit or remove them before checkpoint or release: a/notes.txt"))
			return
		}
		// As benchd does, a release needs a clean tree whose HEAD is the complete checkpoint.
		if op == "release" && f.dirty {
			reply(w, 409, envelope(op, "", false, nil, "conflict", "workspace has uncommitted or untracked files; commit or remove them before checkpoint or release: a/notes.txt"))
			return
		}
		if op == "release" && f.committed {
			reply(w, 409, envelope(op, "", false, nil, "operation_failed", "workspace HEAD vector differs from its complete checkpoint"))
			return
		}
		switch op {
		case "checkpoint":
			f.committed = false
			generation, commit := strings.Repeat("2", 32), fakeCommitA
			if f.countLocked("checkpoint") > 1 && !f.unchanged {
				generation, commit = strings.Repeat("4", 32), fakeCommitE
			}
			reply(w, 200, envelope(op, "", true, benchworkspace.Mutation{Workspace: f.workspace(true, generation, commit, fakeCommitB)}, "", ""))
		case "stop":
			f.stopped = true
			reply(w, 200, envelope(op, "", true, benchworkspace.Mutation{Workspace: f.workspace(true, strings.Repeat("4", 32), fakeCommitE, fakeCommitB)}, "", ""))
		case "release":
			f.leased = false
			reply(w, 200, envelope(op, "", true, benchworkspace.Mutation{Workspace: f.workspace(false, strings.Repeat("4", 32), fakeCommitE, fakeCommitB)}, "", ""))
		}
	case "discard":
		f.serveDiscard(w, request, owned, &f.dirty, &f.committed, f.workspace(true, strings.Repeat("2", 32), fakeCommitA, fakeCommitB), f.key)
	default:
		f.t.Errorf("unexpected operation %s", op)
		reply(w, 400, envelope(op, "", false, nil, "invalid_request", "invalid"))
	}
}

// serveDiscard answers a discard of the bench or the copy as f.discard says.
// A discard fences the workspace's remote sessions, keeps the dirty tree and
// any commit past the checkpoint, and leaves the lease held.
func (f *fakeBenchd) serveDiscard(w http.ResponseWriter, request benchworkspace.Request, owned bool, dirty, moved *bool, ws benchworkspace.Workspace, key string) {
	rid := request.RequestID
	switch {
	case f.discard == "old":
		// A SuperBench without discard refuses the operation before it reads it: no operation, no request id.
		reply(w, 400, envelope("", "", false, nil, "invalid_request", "invalid workspace operation request"))
		return
	case !owned:
		reply(w, 403, envelope("discard", rid, false, nil, "forbidden", "valid holder capability required"))
		return
	case f.discard == "conflict":
		reply(w, 409, envelope("discard", rid, false, nil, "conflict", "workspace has no confirmed checkpoint to return to"))
		return
	case f.discard == "doubt":
		reply(w, 409, envelope("discard", rid, false, nil, "operation_in_doubt",
			"discard did not finish; the changes are retained as "+discardID+"; inspect the workspace before using another request id"))
		return
	}
	if f.execKey == key {
		f.execution = ""
	}
	head := ws.Checkpoint.Members[0].Commit
	if *moved {
		head = fakeCommitE
	}
	paths, first := uint64(0), []string{}
	if *dirty {
		paths, first = 2, []string{"a/notes.txt", "a/build/out.bin"}
	}
	*dirty, *moved = false, false
	out := benchworkspace.DiscardOutcome{Workspace: ws, Discard: benchworkspace.Discard{ID: discardID, Retained: "/state/workspace-discards/" + key + "/" + discardID,
		Members: []benchworkspace.DiscardMember{
			{Name: "a", Checkpoint: ws.Checkpoint.Members[0].Commit, DiscardedHead: head, Paths: paths, FirstPaths: first},
			{Name: "b", Checkpoint: ws.Checkpoint.Members[1].Commit, DiscardedHead: ws.Checkpoint.Members[1].Commit, Paths: 0, FirstPaths: []string{}}}}}
	body := envelope("discard", rid, true, out, "", "")
	f.receipts[rid] = body
	reply(w, 200, body)
}

// copyWorkspace is the copy as benchd shows it, recovered from the bench's baseline.
func (f *fakeBenchd) copyWorkspace(held bool, phase string, commit string) benchworkspace.Workspace {
	w := benchworkspace.Workspace{Key: f.copyKey, BenchID: copyBenchID, Phase: phase, MemberCount: 2, CheckpointRepository: "a", ReadyForAcquisition: !held && phase == "ready",
		QuotaBytes: 1 << 30, QuotaInodes: 1 << 20, RecoveredFrom: &benchworkspace.Recovery{BenchID: benchID, Seal: fakeCommitA, ManifestSHA256: strings.Repeat("c", 64)},
		Checkpoint: &benchworkspace.Checkpoint{GenerationID: strings.Repeat("7", 32), ManifestSHA256: strings.Repeat("8", 64),
			Members: []benchworkspace.Commit{{Name: "a", Commit: commit}, {Name: "b", Commit: fakeCommitB}}, Seal: commit}}
	if held {
		w.Lease = &benchworkspace.LeaseSummary{Holder: f.holder, Mode: "cooperative", StopRequested: f.copyStopped}
	}
	return w
}

// serveCopy is benchd's answer for the copy's key, recorded as "copy:<op>".
func (f *fakeBenchd) serveCopy(w http.ResponseWriter, request benchworkspace.Request) {
	op, rid := request.Operation, request.RequestID
	f.ops = append(f.ops, "copy:"+op)
	if body, ok := f.receipts[rid]; ok && rid != "" {
		reply(w, 200, body)
		return
	}
	owned := f.copyLeased && request.LeaseToken == copyToken
	conflict := func() {
		reply(w, 409, envelope(op, rid, false, nil, "conflict", "workspace state conflicts with this operation"))
	}
	dirty := func() {
		reply(w, 409, envelope(op, "", false, nil, "conflict", "workspace has uncommitted or untracked files; commit or remove them before checkpoint or release: a/scratch.txt"))
	}
	head := fakeCommitA
	if f.copyMoved {
		head = fakeCommitE
	}
	switch op {
	case "recover":
		if request.Source == nil || request.Source.BenchID != benchID || request.Source.Commit != fakeCommitA || !strings.HasPrefix(request.Repositories[0].Branch, "card/card_card01-check-") {
			f.t.Errorf("recover not from the bench's checkpoint under a distinct branch: %+v", request)
		}
		body := envelope(op, rid, true, benchworkspace.Mutation{Workspace: f.copyWorkspace(false, "ready", fakeCommitA), RootPath: "/data/benches/" + f.copyKey}, "", "")
		f.receipts[rid] = body
		reply(w, 200, body)
	case "lease":
		f.copyLeased, f.copyStopped = true, false
		body := envelope(op, rid, true, benchworkspace.Mutation{Workspace: f.copyWorkspace(true, "ready", fakeCommitA), Grant: &benchworkspace.Grant{LeaseToken: copyToken}, RootPath: "/data/benches/" + f.copyKey}, "", "")
		f.receipts[rid] = body
		reply(w, 200, body)
	case "checkpoint":
		if !owned {
			conflict()
			return
		}
		if f.execKey == f.copyKey {
			f.execution = ""
		}
		if f.copyDirty {
			dirty()
			return
		}
		reply(w, 200, envelope(op, "", true, benchworkspace.Mutation{Workspace: f.copyWorkspace(true, "ready", head)}, "", ""))
	case "stop":
		if !owned {
			conflict()
			return
		}
		f.copyStopped = true
		reply(w, 200, envelope(op, "", true, benchworkspace.Mutation{Workspace: f.copyWorkspace(true, "ready", head)}, "", ""))
	case "release":
		if !owned {
			reply(w, 403, envelope(op, "", false, nil, "forbidden", "valid holder capability required"))
			return
		}
		if f.copyDirty {
			dirty()
			return
		}
		if f.copyRefused {
			conflict()
			return
		}
		f.copyLeased = false
		reply(w, 200, envelope(op, "", true, benchworkspace.Mutation{Workspace: f.copyWorkspace(false, "ready", head)}, "", ""))
	case "discard":
		ws := f.copyWorkspace(true, "ready", fakeCommitA)
		f.serveDiscard(w, request, owned, &f.copyDirty, &f.copyMoved, ws, f.copyKey)
	case "reclaim":
		if f.copyLeased {
			conflict()
			return
		}
		f.copyReclaimed = true
		reply(w, 200, envelope(op, "", true, benchworkspace.Mutation{Workspace: f.copyWorkspace(false, "reclaimed", head)}, "", ""))
	default:
		f.t.Errorf("unexpected copy operation %s", op)
		reply(w, 400, envelope(op, "", false, nil, "invalid_request", "invalid"))
	}
}
