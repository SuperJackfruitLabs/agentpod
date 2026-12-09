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
