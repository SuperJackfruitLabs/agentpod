package benchlaunch

import (
	"bytes"
	"context"
	"testing"
)

const testPrincipal = "prn_0123456789abcdef0123"

// runPrincipalTrial creates, prepares and executes one attempt on the
// registered launch, with principal on its spec (none when empty).
func runPrincipalTrial(t *testing.T, principal string) *trial {
	t.Helper()
	tr := newTrial(t)
	tr.absent = true
	first := creating(tr.spec, "attempt-1")
	first.AgentPrincipal = principal
	tr.spec = first
	tr.current.Store(&first)
	if _, err := tr.c.Prepare(context.Background(), first, tr.task); err != nil {
		t.Fatal("prepare", err)
	}
	if _, err := tr.c.Execute(context.Background(), first, admitAll); err != nil {
		t.Fatal("execute", err)
	}
	return tr
}

// The spec's agent principal goes on the create, the lease and the run, and on
// nothing else: checkpoint and release are the lease's own.
func TestRegisteredRequestsCarryAgentPrincipal(t *testing.T) {
	tr := runPrincipalTrial(t, testPrincipal)
	seen := map[string]bool{}
	for _, s := range tr.requests {
		want := ""
		switch s.request.Operation {
		case "create", "lease", "run":
			want = testPrincipal
			seen[s.request.Operation] = true
		}
		if s.request.AgentPrincipal != want {
			t.Fatalf("%s sent agent_principal %q, want %q", s.request.Operation, s.request.AgentPrincipal, want)
		}
	}
	if !seen["create"] || !seen["lease"] || !seen["run"] {
		t.Fatal("not every growth request was sent", seen)
	}
}

// A spec without a principal sends today's bytes: no request names the field.
func TestRegisteredRequestsUnchangedWithoutPrincipal(t *testing.T) {
	tr := runPrincipalTrial(t, "")
	for _, s := range tr.requests {
		if bytes.Contains(s.raw, []byte("agent_principal")) {
			t.Fatalf("%s names an agent principal: %s", s.request.Operation, s.raw)
		}
		if s.request.Operation == "lease" {
			want := `{"version":"superbench.v2","operation":"lease","key":"cp_test","holder":"cp_attempt-1","request_id":"lease_attempt-1"}`
			if string(s.raw) != want {
				t.Fatalf("lease bytes changed:\n%s\nwant\n%s", s.raw, want)
			}
		}
	}
}
