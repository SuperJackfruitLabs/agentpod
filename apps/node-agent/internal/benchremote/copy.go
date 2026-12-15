package benchremote

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchdispatch"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchlaunch"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchworkspace"
)

// A checks-only stage (spec.ChecksOnly) checks the card's work without working
// in the writer's tree. Prepare leases and checkpoints the card's bench as for
// any remote stage, which confirms its last checkpoint, then recovers a copy of
// that checkpoint into a workspace of the record's own (SuperBench recover: a
// new key and distinct task refs), leases it and takes its baseline. The agent
// attaches to the copy. Finish checkpoints the copy (a dirty copy is refused
// "dirty" as any tree is), releases and reclaims it, then refuses "committed"
// if any member moved past its baseline; otherwise the card's bench, which
// nobody touched, is checkpointed unchanged, released, and completes.
//
// The copy's lease token, like the bench's, lives only in its journaled step.
// Its end (stop, release, reclaim) is sent directly: each is token-scoped or
// key-scoped and safe to repeat, and it must still run after the record has
// ended and no longer owns the card's bench.

// CopyCapability is what a node advertises when it serves checks-only stages.
const CopyCapability = "bench.remote.checks-only"

// copyKey is the copy's workspace key: one per record, never the card's.
func copyKey(spec benchdispatch.SourceSpec) string { return "ck_" + digest([]byte(spec.Holder)) }

// copyBranch is the copy's task branch in every member: distinct from the
// card's (SuperBench recovery requires it) and from every other attempt's, and
// under card/, the only branches a bench host's deploy key may push (the forge's
// pre-receive limit). Not card/<card>/…: a ref cannot nest under the card's own
// branch. The forge keeps it after the copy is reclaimed (a deploy key may not
// delete); the hub names it on the card so it can be removed (CopyBranch).
func copyBranch(spec benchdispatch.SourceSpec) string {
	return CopyBranch(spec.Identity.CardID, spec.Identity.AttemptID)
}

// CopyBranch is a checks-only attempt's copy branch, from its card and attempt:
// the hub derives the same name.
func CopyBranch(cardID, attemptID string) string {
	return "card/" + cardID + "-check-" + digest([]byte(attemptID))[:12]
}

func copyLeaseRequest(spec benchdispatch.SourceSpec) benchworkspace.Request {
	return benchworkspace.Request{Version: benchworkspace.Version, Operation: "lease", Key: copyKey(spec), Holder: spec.Holder,
		RequestID: "cl_" + digest([]byte(spec.Holder)), AgentPrincipal: spec.AgentPrincipal}
}

// copyRecoverRequest recovers the bench's checkpoint b into the copy: every
// member the record prepared, under the copy's branch, from the seal in the
// checkpoint repository.
func (c Coordinator) copyRecoverRequest(spec benchdispatch.SourceSpec, b benchdispatch.SourceBinding) (benchworkspace.Request, error) {
	yes := true
	request := benchworkspace.Request{Version: benchworkspace.Version, Operation: "recover", Key: copyKey(spec), Initialize: &yes,
		RequestID: "cr_" + digest([]byte(spec.Holder)), AgentPrincipal: spec.AgentPrincipal}
	for _, r := range c.Repositories {
		request.Repositories = append(request.Repositories, benchworkspace.Repository{Name: r.Name, Repository: r.Repository, Branch: copyBranch(spec)})
		if r.Name == spec.CheckpointRepository {
			request.Source = &benchworkspace.Source{Repository: r.Repository, BenchID: b.BenchID, Commit: b.Checkpoint.Seal, ManifestSHA256: b.Checkpoint.ManifestSHA256}
		}
	}
	raw, err := json.Marshal(request)
	if err != nil || request.Source == nil {
		return request, benchdispatch.ErrInvalid
	}
	if _, err = benchworkspace.Parse(raw); err != nil {
		return request, benchdispatch.ErrInvalid
	}
	return request, nil
}

// readState is the record's remote state, read under the lock.
func (c Coordinator) readState(ctx context.Context, spec benchdispatch.SourceSpec) (state, benchlaunch.RemoteView, error) {
	var view benchlaunch.RemoteView
	err := c.launch().RemoteUpdate(ctx, spec, func(v benchlaunch.RemoteView) (json.RawMessage, bool, error) {
		view = v
		return nil, false, nil
	})
	if err != nil {
		return state{}, view, err
	}
	s, err := decodeState(view.State)
	return s, view, err
}

// prepareCopy makes the checks-only record's copy, once. A definite refusal
// ends the record: the copy (whatever of it exists) is let go and the card's
// bench released, unchanged.
func (c Coordinator) prepareCopy(ctx context.Context, spec benchdispatch.SourceSpec, b benchdispatch.SourceBinding) error {
	s, _, err := c.readState(ctx, spec)
	if err != nil {
		return benchdispatch.ErrPending
	}
	if s.Copy != nil {
		return nil
	}
	l := c.launch()
	fail := func(code, message string) error {
		_ = c.dropCopy(ctx, spec)
		return l.Terminate(ctx, spec, code, true, message)
	}
	recover, err := c.copyRecoverRequest(spec, b)
	if err != nil {
		return fail("verification_failed", "")
	}
	reply, err := l.Grow(ctx, spec, "copy_recover", recover)
	if code, ok := benchlaunch.RefusalCode(err); ok {
		return fail(code, "")
	} else if err != nil {
		return err
	}
	if !reply.OK {
		return fail(benchlaunch.RefusalFor(reply.Error.Code), benchlaunch.ProducerMessage(reply.Error))
	}
	if m, _ := reply.Result.(*benchworkspace.Mutation); m == nil || m.Workspace.Key != copyKey(spec) || m.Workspace.Phase != "ready" || m.Workspace.Lease != nil {
		return fail("verification_failed", "")
	}
	reply, err = l.Grow(ctx, spec, "copy_lease", copyLeaseRequest(spec))
	if code, ok := benchlaunch.RefusalCode(err); ok {
		return fail(code, "")
	} else if err != nil {
		return err
	}
	if !reply.OK {
		code := benchlaunch.RefusalFor(reply.Error.Code)
		if reply.Error.Code == "conflict" {
			code = "conflict"
		}
		return fail(code, benchlaunch.ProducerMessage(reply.Error))
	}
	token, lease, err := l.Granted(ctx, spec, "copy_lease", copyLeaseRequest(spec))
	if err != nil || lease.Workspace.Key != copyKey(spec) || lease.Workspace.Lease == nil || lease.Workspace.Lease.Holder != spec.Holder {
		return fail("verification_failed", "")
	}
	cp := benchworkspace.Request{Version: benchworkspace.Version, Operation: "checkpoint", Key: copyKey(spec), LeaseToken: token}
	reply, _, _, err = l.Exchange(ctx, spec, "copy_checkpoint", cp)
	if code, ok := benchlaunch.RefusalCode(err); ok {
		return fail(code, "")
	} else if err != nil {
		return err
	}
	if !reply.OK {
		return fail(benchlaunch.RefusalFor(reply.Error.Code), benchlaunch.ProducerMessage(reply.Error))
	}
	m, _ := reply.Result.(*benchworkspace.Mutation)
	commits, ok := sameCommits(m, copyKey(spec), b)
	if !ok {
		// Not the card's checkpoint: the agent would check something else.
		return fail("verification_failed", "")
	}
	return c.update(ctx, spec, func(st *state) bool {
		if st.Copy != nil {
			return false
		}
		st.Copy = &copyState{BenchID: m.Workspace.BenchID, Commits: commits}
		return true
	})
}

// sameCommits reports a checkpoint of key, still leased, whose members are the
// binding's sources by name and commit, and returns those commits.
func sameCommits(m *benchworkspace.Mutation, key string, b benchdispatch.SourceBinding) ([]string, bool) {
	if m == nil || m.Workspace.Key != key || m.Workspace.Checkpoint == nil || m.Workspace.Lease == nil || len(m.Workspace.Checkpoint.Members) != len(b.Sources) {
		return nil, false
	}
	commits := make([]string, 0, len(b.Sources))
	for i, member := range m.Workspace.Checkpoint.Members {
		if member.Name != b.Sources[i].Name || member.Commit != b.Sources[i].Commit {
			return nil, false
		}
		commits = append(commits, member.Commit)
	}
	return commits, true
}

// moved names the members a checkpoint of the copy shows past their baseline.
func moved(m *benchworkspace.Mutation, baseline []string) ([]string, bool) {
	if m == nil || m.Workspace.Checkpoint == nil || len(m.Workspace.Checkpoint.Members) != len(baseline) {
		return nil, false
	}
	var names []string
	for i, member := range m.Workspace.Checkpoint.Members {
		if member.Commit != baseline[i] {
			names = append(names, member.Name)
		}
	}
	return names, true
}

// committedMessage says which members of the copy were committed to.
func committedMessage(members []string) string {
	return "a checks-only stage makes no commit; its copy has commits past the checkpoint in " + strings.Join(members, ", ")
}

// copyHeld is a copy whose release SuperBench refused and nothing here can
// free (a tree discard cannot clean, or a SuperBench without discard). It is
// reported like a held bench: the record's status says lease "held" with this
// message, which names the copy's key, and the hub says it on the card.
type copyHeld struct{ message string }

func (e *copyHeld) Error() string { return e.message }

// heldMessage names the held copy's key with SuperBench's words, within the
// wire's 256 bytes.
func heldMessage(key, said string) string {
	return bounded("checks-only copy " + key + " is held: " + said)
}

// bounded cuts text to the wire's 256 bytes at a rune boundary.
func bounded(text string) string {
	for len(text) > 256 {
		_, size := utf8.DecodeLastRuneInString(text)
		text = text[:len(text)-size]
	}
	return text
}

// dropCopy ends the copy: stop (fencing every session), release, and reclaim.
// A copy whose release is refused for its tree is discarded first when
// SuperBench can, so a cancelled check never holds a workspace; one that still
// cannot be released is recorded held (copyHeld), never dropped silently. It is
// safe to repeat, and nil once the copy is gone or was never made; ErrPending
// while SuperBench's answer is unknown. A reclaim that fails is tried again by
// the next call.
func (c Coordinator) dropCopy(ctx context.Context, spec benchdispatch.SourceSpec) error {
	if !spec.ChecksOnly || c.Client == nil {
		return nil
	}
	s, _, err := c.readState(ctx, spec)
	if err != nil {
		return benchdispatch.ErrPending
	}
	if s.Copy != nil && s.Copy.Reclaimed {
		return nil
	}
	key := copyKey(spec)
	token, _, terr := c.launch().Granted(ctx, spec, "copy_lease", copyLeaseRequest(spec))
	// No lease was ever granted (the copy failed before it, or was never made): nothing to release.
	if terr == nil && (s.Copy == nil || !s.Copy.Released) {
		_, _ = c.Client.Do(ctx, benchworkspace.Request{Version: benchworkspace.Version, Operation: "stop", Key: key, LeaseToken: token})
		said, err := c.releaseCopy(ctx, spec, key, token)
		if err != nil {
			return err
		}
		if said != "" {
			message := heldMessage(key, said)
			_ = c.update(ctx, spec, func(st *state) bool {
				if st.Copy == nil || st.Copy.Held == message {
					return false
				}
				st.Copy.Held = message
				return true
			})
			return &copyHeld{message: message}
		}
	}
	if err := c.update(ctx, spec, func(st *state) bool {
		if st.Copy == nil {
			st.Copy = &copyState{Commits: []string{}}
		}
		changed := !st.Copy.Released || st.Copy.Held != ""
		st.Copy.Released, st.Copy.Held = true, ""
		return changed
	}); err != nil {
		return benchdispatch.ErrPending
	}
	reply, err := c.Client.Do(ctx, benchworkspace.Request{Version: benchworkspace.Version, Operation: "reclaim", Key: key})
	var f *benchworkspace.Failure
	if err == nil && reply != nil && reply.OK || errors.As(err, &f) && f.Code == "not_found" {
		_ = c.update(ctx, spec, func(st *state) bool { st.Copy.Reclaimed = true; return true })
	}
	return nil
}

// releaseCopy releases the copy's lease with its token. It answers "" once the
// lease is gone, or SuperBench's words when the release is refused for good. A
// release refused for the copy's tree discards the tree (when SuperBench can)
// and releases again. An answer it cannot read is ErrPending.
func (c Coordinator) releaseCopy(ctx context.Context, spec benchdispatch.SourceSpec, key, token string) (string, error) {
	release := benchworkspace.Request{Version: benchworkspace.Version, Operation: "release", Key: key, LeaseToken: token}
	said := func(f *benchworkspace.Failure) string {
		if f.Response != nil && f.Response.Error != nil {
			if m := benchlaunch.ProducerMessage(f.Response.Error); m != "" {
				return m
			}
		}
		return "release refused (" + f.Code + ")"
	}
	refused := ""
	for try := 0; try < 2; try++ {
		reply, err := c.Client.Do(ctx, release)
		var f *benchworkspace.Failure
		switch {
		case err == nil && reply != nil && reply.OK:
			return "", nil
		case !errors.As(err, &f) || f.Uncertain:
			return "", benchdispatch.ErrPending
		case f.Code == "forbidden" || f.Code == "not_found":
			return "", nil // the token no longer owns a lease there: it is gone
		case f.Code == "conflict" && try == 0:
			refused = said(f)
			discard := benchworkspace.Request{Version: benchworkspace.Version, Operation: "discard", Key: key, LeaseToken: token,
				RequestID: "cd_" + digest([]byte(spec.Holder))}
			if _, err := c.Client.Do(ctx, discard); err != nil {
				var d *benchworkspace.Failure
				if !errors.As(err, &d) || d.Code != "conflict" {
					// No discard here (an older SuperBench), or it did not finish: the copy stays held.
					why := "unreachable"
					if d != nil {
						why = d.Code
					}
					return refused + "; it could not be discarded (" + why + ")", nil
				}
			}
		default:
			return said(f), nil
		}
	}
	return refused, nil
}

// finishCopy goes on with a checks-only finish once the copy checkpointed
// clean. A member past its baseline (now, or in a discard of the copy) is a
// commit the stage may not make: the record ends refused "committed". Either
// way the copy is let go (a release that does not go through is tried again by
// later status reads, never holding the finish). Then the card's bench, which
// nobody touched, is checkpointed: unchanged, its reply is the completion's.
func (c Coordinator) finishCopy(ctx context.Context, spec benchdispatch.SourceSpec, b benchdispatch.SourceBinding, copied *benchworkspace.Mutation) (*benchworkspace.Mutation, []byte, error) {
	l := c.launch()
	s, _, err := c.readState(ctx, spec)
	if err != nil || s.Copy == nil {
		return nil, nil, benchdispatch.ErrPending
	}
	names, ok := moved(copied, s.Copy.Commits)
	if !ok || copied.Workspace.Key != copyKey(spec) {
		_ = c.dropCopy(ctx, spec)
		return nil, nil, l.Terminate(ctx, spec, "verification_failed", true, "")
	}
	if s.Discarded != nil {
		for _, m := range s.Discarded.Members {
			if m.Committed && !slices.Contains(names, m.Name) {
				names = append(names, m.Name)
			}
		}
	}
	if err := c.update(ctx, spec, func(st *state) bool {
		changed := !st.Checkpointed || len(names) > 0 && !st.Copy.Committed
		st.Checkpointed = true
		st.Copy.Committed = st.Copy.Committed || len(names) > 0
		return changed
	}); err != nil {
		return nil, nil, benchdispatch.ErrPending
	}
	// The copy must be gone before the card's bench settles: one SuperBench will not release is said, never left behind.
	dropped := c.dropCopy(ctx, spec)
	var held *copyHeld
	isHeld := errors.As(dropped, &held)
	if len(names) > 0 {
		slices.Sort(names)
		message := committedMessage(names)
		if isHeld {
			message = held.message + "; " + message
		}
		return nil, nil, l.Terminate(ctx, spec, "committed", true, bounded(message))
	}
	if isHeld {
		return nil, nil, l.Terminate(ctx, spec, "verification_failed", true, held.message)
	}
	if dropped != nil {
		return nil, nil, benchdispatch.ErrPending
	}
	token, err := l.LeaseToken(ctx, spec)
	if err != nil {
		return nil, nil, err
	}
	request := benchworkspace.Request{Version: benchworkspace.Version, Operation: "checkpoint", Key: spec.BenchKey, LeaseToken: token}
	reply, body, _, err := l.Exchange(ctx, spec, "finish_bench_checkpoint", request)
	if err != nil {
		return nil, nil, err
	}
	if !reply.OK {
		code := benchlaunch.RefusalFor(reply.Error.Code)
		return nil, nil, l.Terminate(ctx, spec, code, code != "stale_owner", benchlaunch.ProducerMessage(reply.Error))
	}
	cp, _ := reply.Result.(*benchworkspace.Mutation)
	if _, same := sameCommits(cp, spec.BenchKey, b); !same {
		// Nobody works in the card's bench during a check: a moved bench is not this check's to settle.
		return nil, nil, l.Terminate(ctx, spec, "verification_failed", true, "")
	}
	return cp, body, nil
}
