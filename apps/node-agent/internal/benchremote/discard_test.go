package benchremote

import (
	"context"
	"reflect"
	"strings"
	"testing"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchlaunch"
)

// dirtyFinish prepares, attaches and finishes with a dirty tree, as the agent's
// last retry leaves it: the finish is refused "dirty" and the lease kept.
func (tr *trial) dirtyFinish(t *testing.T) string {
	t.Helper()
	binding := tr.prepare(t)
	tr.attach(t, binding, testKey(1))
	tr.dirty = true
	_, err := tr.c.Finish(context.Background(), tr.spec, binding, report)
	wantCode(t, err, "dirty")
	return binding
}

func TestDiscardReturnsTheTreeToItsCheckpointAndTheFinishGoesOn(t *testing.T) {
	tr := newTrial(t)
	binding := tr.dirtyFinish(t)
	n := len(tr.sequence(0))
	d, err := tr.c.Discard(context.Background(), tr.spec, binding)
	if err != nil {
		t.Fatal("discard", err)
	}
	want := Discarded{ID: discardID, Members: []DiscardedMember{{Name: "a", Paths: 2, FirstPaths: []string{"a/notes.txt", "a/build/out.bin"}},
		{Name: "b", FirstPaths: []string{}}}}
	if !reflect.DeepEqual(d, want) {
		t.Fatalf("discard answered %+v", d)
	}
	if got := tr.sequence(n); !reflect.DeepEqual(got, []string{"discard"}) || !tr.leased || tr.stopped {
		t.Fatal("a discard is one discard, and the lease stays held for the finish", got)
	}
	// Asked again (a lost reply), it answers what it kept, without a second discard.
	again, err := tr.c.Discard(context.Background(), tr.spec, binding)
	if err != nil || !reflect.DeepEqual(again, want) || tr.count("discard") != 1 {
		t.Fatal("a repeated discard is not its first answer", again, err)
	}
	if _, _, s := tr.journal(t); s.Discarded == nil || s.Discarded.ID != discardID {
		t.Fatal("the discard is not journaled", s.Discarded)
	}
	completion, err := tr.c.Finish(context.Background(), tr.spec, binding, report)
	if err != nil || tr.leased || len(completion.Service.Checkpoints) != 2 {
		t.Fatal("the finish after a discard did not checkpoint and release", err)
	}
}

func TestDiscardOnASuperBenchWithoutItIsUnsupportedAndChangesNothing(t *testing.T) {
	tr := newTrial(t)
	binding := tr.dirtyFinish(t)
	tr.discard = "old"
	n := len(tr.sequence(0))
	_, err := tr.c.Discard(context.Background(), tr.spec, binding)
	wantCode(t, err, "unsupported")
	if !strings.Contains(benchlaunch.RefusalMessage(err), "update SuperBench") {
		t.Fatal("unsupported does not say why", benchlaunch.RefusalMessage(err))
	}
	if got := tr.sequence(n); !reflect.DeepEqual(got, []string{"discard"}) || !tr.leased || tr.stopped {
		t.Fatal("an unsupported discard stopped or released the lease", got)
	}
	if status, err := tr.c.Status(context.Background(), tr.spec); err != nil || status.State != "prepared" {
		t.Fatal("the record did not stay as it was", status.State, err)
	}
}

func TestDiscardRefusalsSayWhyAndKeepTheLease(t *testing.T) {
	for mode, want := range map[string]struct{ code, message string }{
		"conflict": {"conflict", "workspace has no confirmed checkpoint to return to"},
		"doubt":    {"in_doubt", "the changes are retained as " + discardID},
	} {
		t.Run(mode, func(t *testing.T) {
			tr := newTrial(t)
			binding := tr.dirtyFinish(t)
			tr.discard = mode
			_, err := tr.c.Discard(context.Background(), tr.spec, binding)
			wantCode(t, err, want.code)
			if !strings.Contains(benchlaunch.RefusalMessage(err), want.message) || !tr.leased {
				t.Fatal("refusal", benchlaunch.RefusalMessage(err))
			}
			// The answer is journaled: asked again, the same refusal, never a second discard.
			_, again := tr.c.Discard(context.Background(), tr.spec, binding)
			wantCode(t, again, want.code)
			if tr.count("discard") != 1 {
				t.Fatal("a refused discard was sent again", tr.count("discard"))
			}
		})
	}
}

func TestDiscardBeforeAnyAttachIsRefused(t *testing.T) {
	tr := newTrial(t)
	binding := tr.prepare(t)
	_, err := tr.c.Discard(context.Background(), tr.spec, binding)
	wantCode(t, err, "conflict")
	if tr.count("discard") != 0 {
		t.Fatal("a discard reached benchd for an agent that never attached")
	}
}

func checksOnlyTrial(t *testing.T) *trial {
	tr := newTrial(t)
	tr.spec.ChecksOnly = true
	tr.unchanged = true
	return tr
}

func TestChecksOnlyWorksInItsOwnCopyAndSettlesTheBenchUnchanged(t *testing.T) {
	tr := checksOnlyTrial(t)
	binding := tr.prepare(t)
	if got := tr.sequence(0); !reflect.DeepEqual(got, []string{"status", "lease", "checkpoint", "copy:recover", "copy:lease", "copy:checkpoint"}) {
		t.Fatal("prepare leases and checkpoints the bench, then recovers, leases and checkpoints the copy", got)
	}
	tr.attach(t, binding, testKey(1))
	if tr.execKey != tr.copyKey {
		t.Fatal("the agent's certificate is not for the copy", tr.execKey)
	}
	n := len(tr.sequence(0))
	completion, err := tr.c.Finish(context.Background(), tr.spec, binding, report)
	if err != nil {
		t.Fatal("finish", err)
	}
	if got := tr.sequence(n); !reflect.DeepEqual(got, []string{"copy:checkpoint", "copy:stop", "copy:release", "copy:reclaim", "checkpoint", "stop", "release"}) {
		t.Fatal("finish checkpoints the copy, lets it go, then checkpoints and releases the bench", got)
	}
	for i, m := range completion.Service.Checkpoints {
		if m.Commit != completion.Source.Sources[i].Commit {
			t.Fatal("the bench's checkpoint is not unchanged", m)
		}
	}
	if tr.leased || tr.copyLeased || !tr.copyReclaimed {
		t.Fatal("the bench or the copy is still held", tr.leased, tr.copyLeased, tr.copyReclaimed)
	}
	if _, _, s := tr.journal(t); s.Copy == nil || !s.Copy.Released || !s.Copy.Reclaimed || s.Copy.Committed {
		t.Fatal("the copy's end is not journaled", s.Copy)
	}
}

func TestChecksOnlyCommitInTheCopyIsRefusedAndEverythingIsLetGo(t *testing.T) {
	tr := checksOnlyTrial(t)
	binding := tr.prepare(t)
	tr.attach(t, binding, testKey(1))
	tr.copyMoved = true
	n := len(tr.sequence(0))
	_, err := tr.c.Finish(context.Background(), tr.spec, binding, report)
	wantCode(t, err, "committed")
	if !strings.Contains(benchlaunch.RefusalMessage(err), "past the checkpoint in a") {
		t.Fatal("committed does not name the member", benchlaunch.RefusalMessage(err))
	}
	// The copy is let go; the record ends refused, and its own end saves the untouched bench and releases it.
	want := []string{"copy:checkpoint", "copy:stop", "copy:release", "copy:reclaim", "status", "checkpoint", "stop", "release"}
	if got := tr.sequence(n); !reflect.DeepEqual(got, want) || tr.leased || tr.copyLeased || !tr.copyReclaimed {
		t.Fatal("a refused check did not let the copy and the bench go", got)
	}
}

func TestChecksOnlyDirtyCopyIsDiscardedAndAMovedHeadStillRefused(t *testing.T) {
	tr := checksOnlyTrial(t)
	binding := tr.prepare(t)
	tr.attach(t, binding, testKey(1))
	tr.copyDirty, tr.copyMoved = true, true
	_, err := tr.c.Finish(context.Background(), tr.spec, binding, report)
	wantCode(t, err, "dirty")
	d, err := tr.c.Discard(context.Background(), tr.spec, binding)
	if err != nil || !d.Members[0].Committed || tr.count("copy:discard") != 1 || tr.count("discard") != 0 {
		t.Fatal("the copy, not the bench, is discarded, and its moved HEAD is named", d, err, tr.sequence(0))
	}
	_, err = tr.c.Finish(context.Background(), tr.spec, binding, report)
	wantCode(t, err, "committed")
}

func TestChecksOnlyCancelLetsTheCopyGo(t *testing.T) {
	tr := checksOnlyTrial(t)
	binding := tr.prepare(t)
	tr.attach(t, binding, testKey(1))
	tr.superseded.Store(true)
	if _, err := tr.c.Cancel(context.Background(), tr.spec); err != nil {
		wantCode(t, err, "stale_owner") // the record's own end
	}
	if tr.leased || tr.copyLeased || !tr.copyReclaimed {
		t.Fatal("a cancelled check still holds the bench or the copy", tr.sequence(0))
	}
}

func TestChecksOnlyAttachMakesTheCopyAPrepareDidNot(t *testing.T) {
	tr := checksOnlyTrial(t)
	// Prepared as a stage of any kind is, its copy not made yet (a prepare answered from its status).
	p, err := tr.c.launch().Prepare(context.Background(), tr.spec, tr.task)
	if err != nil {
		t.Fatal(err)
	}
	tr.attach(t, p.BindingSHA256, testKey(1))
	if tr.count("copy:recover") != 1 || tr.execKey != tr.copyKey {
		t.Fatal("the agent attached to something other than its copy", tr.sequence(0))
	}
}

func TestChecksOnlyCopyBranchIsUnderCardForTheForgeLimit(t *testing.T) {
	tr := checksOnlyTrial(t)
	b := copyBranch(tr.spec)
	// The forge lets a bench host's deploy key push only card/*, beside (never under) the card's own branch.
	if !strings.HasPrefix(b, "card/card_card01-check-") || strings.HasPrefix(b, "card/card_card01/") || b != CopyBranch("card_card01", "attempt-1") {
		t.Fatal("copy branch", b)
	}
}

func TestChecksOnlyHeldCopyIsReportedWithItsKeyNeverDropped(t *testing.T) {
	tr := checksOnlyTrial(t)
	binding := tr.prepare(t)
	tr.attach(t, binding, testKey(1))
	tr.copyDirty, tr.discard = true, "old"
	tr.superseded.Store(true)
	status, err := tr.c.Cancel(context.Background(), tr.spec)
	if err != nil || !status.LeaseHeld || !strings.HasPrefix(status.Message, "checks-only copy "+tr.copyKey+" is held: workspace has uncommitted") ||
		!strings.Contains(status.Message, "could not be discarded") || len(status.Message) > 256 {
		t.Fatalf("a held copy was not reported: %+v %v", status, err)
	}
	if !tr.copyLeased || tr.copyReclaimed {
		t.Fatal("a held copy was reclaimed")
	}
	if _, _, s := tr.journal(t); s.Copy == nil || s.Copy.Held == "" || s.Copy.Released {
		t.Fatal("the held copy is not journaled", s.Copy)
	}
	// An operator frees it: the next status lets it go and reports nothing held.
	tr.copyDirty = false
	status, err = tr.c.Status(context.Background(), tr.spec)
	if status.LeaseHeld || tr.copyLeased || !tr.copyReclaimed {
		t.Fatal("a freed copy is still reported held", status, err)
	}
}

func TestChecksOnlyFinishFailsWhenItsCopyCannotBeReleased(t *testing.T) {
	tr := checksOnlyTrial(t)
	binding := tr.prepare(t)
	tr.attach(t, binding, testKey(1))
	tr.copyRefused, tr.discard = true, "old"
	_, err := tr.c.Finish(context.Background(), tr.spec, binding, report)
	wantCode(t, err, "verification_failed")
	if !strings.HasPrefix(benchlaunch.RefusalMessage(err), "checks-only copy "+tr.copyKey+" is held") {
		t.Fatal("the failure does not name the held copy", benchlaunch.RefusalMessage(err))
	}
	if tr.copyReclaimed {
		t.Fatal("the card's bench settled while its copy was held")
	}
}
