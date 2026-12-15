package benchdispatch

import (
	"encoding/json"
	"net/http"
	"sync"
	"testing"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchworkspace"
)

const testPrincipal = "prn_0123456789abcdef0123"

// The grouped launch names the spec's agent principal on its create, lease and
// run, and on nothing else.
func TestSourceRequestsCarryAgentPrincipal(t *testing.T) {
	trial := sourceFixture(t, true)
	trial.spec.AgentPrincipal = testPrincipal
	var mu sync.Mutex
	got := map[string]string{}
	trial.intercept = func(_ http.ResponseWriter, _ *http.Request, r benchworkspace.Request) bool {
		mu.Lock()
		got[r.Operation] = r.AgentPrincipal
		mu.Unlock()
		return false
	}
	if _, err := trial.coordinator.Prepare(t.Context(), trial.spec, trial.task); err != nil {
		t.Fatal(err)
	}
	for _, op := range []string{"create", "lease"} {
		if got[op] != testPrincipal {
			t.Fatalf("%s sent agent_principal %q", op, got[op])
		}
	}
	if got["checkpoint"] != "" {
		t.Fatal("a checkpoint named the agent")
	}
	p, err := trial.coordinator.Store.BoundSource(t.Context(), trial.spec)
	if err != nil {
		t.Fatal(err)
	}
	run, _, err := trial.coordinator.Store.boundRun(p, trial.spec)
	if err != nil || run.AgentPrincipal != testPrincipal {
		t.Fatal("the bound run does not name the agent", err, run.AgentPrincipal)
	}
}

// Without a principal the create and the lease are the bytes they always were.
func TestSourceRequestsUnchangedWithoutPrincipal(t *testing.T) {
	trial := sourceFixture(t, true)
	repos := []benchworkspace.Repository{{Name: "a", Repository: "/authorized/a", Branch: "card/c", Base: "main"}}
	create, _ := json.Marshal(CreateRequest(trial.spec, repos))
	wantCreate := `{"version":"superbench.v2","operation":"create","key":"` + trial.spec.BenchKey + `","repositories":[{"name":"a","repository":"/authorized/a","branch":"card/c","base":"main"}],"checkpoint_repository":"a","request_id":"source-create","initialize":true}`
	if string(create) != wantCreate {
		t.Fatalf("create bytes changed:\n%s\nwant\n%s", create, wantCreate)
	}
	lease, _ := json.Marshal(LeaseRequest(trial.spec))
	wantLease := `{"version":"superbench.v2","operation":"lease","key":"` + trial.spec.BenchKey + `","holder":"` + trial.spec.Holder + `","request_id":"source-lease"}`
	if string(lease) != wantLease {
		t.Fatalf("lease bytes changed:\n%s\nwant\n%s", lease, wantLease)
	}
}

// A spec's principal is an agent principal, and a create or lease matches the
// spec only when it names the same one.
func TestSourceSpecPrincipalValidatedAndMatched(t *testing.T) {
	trial := sourceFixture(t, true)
	spec := trial.spec
	spec.AgentPrincipal = testPrincipal
	if !validSourceSpec(spec) {
		t.Fatal("a valid principal refused")
	}
	for _, bad := range []string{"prn_ABCDEF6789abcdef0123", "prn_0123456789abcdef012", "agt_0123456789abcdef0123"} {
		bent := spec
		bent.AgentPrincipal = bad
		if validSourceSpec(bent) {
			t.Fatal("principal accepted", bad)
		}
	}
	create := CreateRequest(spec, trial.coordinator.Repositories)
	lease := LeaseRequest(spec)
	if !sourceRequestMatches(spec, "create", create) || !sourceRequestMatches(spec, "lease", lease) {
		t.Fatal("the formed requests do not match their spec")
	}
	create.AgentPrincipal, lease.AgentPrincipal = "", ""
	if sourceRequestMatches(spec, "create", create) || sourceRequestMatches(spec, "lease", lease) {
		t.Fatal("a request without the spec's principal matched")
	}
}
