package benchremote

import (
	"bytes"
	"testing"
)

const testPrincipal = "prn_0123456789abcdef0123"

// A checks-only record names its agent on the bench's lease and on its copy's
// recover and lease; checkpoints, stops and releases never carry it.
func TestChecksOnlyRequestsCarryAgentPrincipal(t *testing.T) {
	tr := checksOnlyTrial(t)
	tr.spec.AgentPrincipal = testPrincipal
	tr.prepare(t)
	seen := map[string]bool{}
	for _, s := range tr.requests {
		name := s.request.Operation
		if s.request.Key == tr.copyKey {
			name = "copy:" + name
		}
		want := ""
		switch name {
		case "lease", "copy:recover", "copy:lease":
			want = testPrincipal
			seen[name] = true
		}
		if s.request.AgentPrincipal != want {
			t.Fatalf("%s sent agent_principal %q, want %q", name, s.request.AgentPrincipal, want)
		}
	}
	if !seen["lease"] || !seen["copy:recover"] || !seen["copy:lease"] {
		t.Fatal("not every growth request was sent", seen)
	}
}

// Without a principal no request names the field.
func TestChecksOnlyRequestsUnchangedWithoutPrincipal(t *testing.T) {
	tr := checksOnlyTrial(t)
	tr.prepare(t)
	if len(tr.requests) == 0 {
		t.Fatal("no request recorded")
	}
	for _, s := range tr.requests {
		if bytes.Contains(s.raw, []byte("agent_principal")) {
			t.Fatalf("%s names an agent principal: %s", s.request.Operation, s.raw)
		}
	}
}
