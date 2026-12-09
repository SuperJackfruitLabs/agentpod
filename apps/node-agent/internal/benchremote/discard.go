package benchremote

import (
	"context"
	"encoding/json"
	"strings"
	"unicode"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchdispatch"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchlaunch"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchworkspace"
)

// DiscardCapability is what a node advertises when it serves discard. Whether
// SuperBench on the bench host has the operation is only known when it is
// asked: one that predates it refuses the request as invalid, which Discard
// answers "unsupported", and the hub keeps its earlier path.
const DiscardCapability = "bench.remote.discard"

// Discarded is what a discard of the agent's workspace removed and kept, as
// SuperBench answered: its retained discard id, and for each member how many
// paths it removed, the first of them and whether HEAD had moved past the
// checkpoint. The directory it kept them in stays on the host.
type Discarded struct {
	ID      string            `json:"id"`
	Members []DiscardedMember `json:"members"`
}

// DiscardedMember is one member's part of a discard.
type DiscardedMember struct {
	Name       string   `json:"name"`
	Paths      uint64   `json:"paths"`
	FirstPaths []string `json:"first_paths"`
	Committed  bool     `json:"committed"`
}

// discardRequestID is the record's one discard request id: a retry is the same
// request, which SuperBench answers from its receipt.
func discardRequestID(spec benchdispatch.SourceSpec) string {
	return "dc_" + digest([]byte(spec.Holder))
}

// Discard returns the agent's workspace (the card's bench, or a checks-only
// stage's copy) to its last confirmed checkpoint with SuperBench's discard,
// after the agent ended its turns with a dirty tree. The lease stays held and
// the record unchanged, so the finish that follows checkpoints and releases as
// usual. A refusal changes nothing here and ends nothing: the hub decides.
//
//   - unsupported: SuperBench predates discard (it refused the operation).
//   - conflict: one of discard's preconditions (no confirmed checkpoint, a
//     stray root entry, unmerged paths, too large to keep, nothing to discard),
//     with SuperBench's own words.
//   - in_doubt: the discard did not finish; SuperBench's words name what it
//     kept. The workspace must be inspected.
func (c Coordinator) Discard(ctx context.Context, spec benchdispatch.SourceSpec, binding string) (Discarded, error) {
	var zero Discarded
	if err := c.current(ctx, spec); err != nil {
		return zero, err
	}
	var s state
	err := c.claim(ctx, spec, binding, func(st *state) (bool, error) {
		switch {
		case st.ExecutionID == "":
			return false, refuse("conflict") // never attached: nothing of the agent's to discard
		case st.Checkpointed:
			return false, refuse("conflict") // the work is already checkpointed
		case spec.ChecksOnly && (st.Copy == nil || len(st.Copy.Commits) == 0 || st.Copy.Released):
			return false, refuse("conflict")
		}
		s = *st
		return false, nil
	})
	if err != nil {
		return zero, err
	}
	if s.Discarded != nil {
		return *s.Discarded, nil
	}
	key, token, err := c.agentWorkspace(ctx, spec)
	if err != nil {
		return zero, err
	}
	request := benchworkspace.Request{Version: benchworkspace.Version, Operation: "discard", Key: key, LeaseToken: token, RequestID: discardRequestID(spec)}
	reply, err := c.launch().Discard(ctx, spec, "discard", request)
	if err != nil {
		return zero, err
	}
	if !reply.OK {
		message := benchlaunch.ProducerMessage(reply.Error)
		switch reply.Error.Code {
		case "invalid_request":
			if reply.Operation == "" {
				return zero, &benchlaunch.Refusal{Code: "unsupported", Message: "this SuperBench has no discard; update SuperBench on the bench host"}
			}
			return zero, &benchlaunch.Refusal{Code: "invalid", Message: message}
		case "conflict":
			return zero, &benchlaunch.Refusal{Code: "conflict", Message: message}
		case "operation_in_doubt":
			return zero, &benchlaunch.Refusal{Code: "in_doubt", Message: message}
		case "forbidden", "not_found":
			return zero, refuse("stale_owner") // the token no longer owns the lease
		}
		return zero, &benchlaunch.Refusal{Code: "verification_failed", Message: message}
	}
	out, _ := reply.Result.(*benchworkspace.DiscardOutcome)
	if out == nil || out.Workspace.Key != key || out.Workspace.Lease == nil || out.Workspace.Lease.Holder != spec.Holder {
		return zero, refuse("verification_failed")
	}
	d := Discarded{ID: out.Discard.ID, Members: make([]DiscardedMember, 0, len(out.Discard.Members))}
	for _, m := range out.Discard.Members {
		member := DiscardedMember{Name: m.Name, Paths: m.Paths, FirstPaths: []string{}, Committed: m.DiscardedHead != m.Checkpoint}
		for _, path := range m.FirstPaths {
			if printable(path) {
				member.FirstPaths = append(member.FirstPaths, path)
			}
		}
		d.Members = append(d.Members, member)
	}
	err = c.update(ctx, spec, func(st *state) bool {
		if st.Discarded != nil {
			d = *st.Discarded
			return false
		}
		st.Discarded = &d
		// A checks-only copy whose HEAD had moved held a commit the stage may not make.
		if st.Copy != nil {
			for _, m := range d.Members {
				st.Copy.Committed = st.Copy.Committed || m.Committed
			}
		}
		return true
	})
	if err != nil {
		return zero, benchdispatch.ErrPending
	}
	return d, nil
}

// update changes the record's remote state, whatever its phase.
func (c Coordinator) update(ctx context.Context, spec benchdispatch.SourceSpec, change func(*state) bool) error {
	return c.launch().RemoteUpdate(ctx, spec, func(v benchlaunch.RemoteView) (json.RawMessage, bool, error) {
		s, err := decodeState(v.State)
		if err != nil || !change(&s) {
			return nil, false, err
		}
		return s.encode(), true, nil
	})
}

// printable is a path SuperBench named that the hub can carry: no control
// characters (Git quotes unusual names, but a quoted name may still hold one).
func printable(path string) bool {
	return path != "" && !strings.ContainsFunc(path, unicode.IsControl)
}

// agentWorkspace is where the agent works: a checks-only stage's copy, else
// the card's bench. It returns the key and the lease token, reading only the journal.
func (c Coordinator) agentWorkspace(ctx context.Context, spec benchdispatch.SourceSpec) (string, string, error) {
	l := c.launch()
	if !spec.ChecksOnly {
		token, err := l.LeaseToken(ctx, spec)
		return spec.BenchKey, token, err
	}
	token, _, err := l.Granted(ctx, spec, "copy_lease", copyLeaseRequest(spec))
	return copyKey(spec), token, err
}
