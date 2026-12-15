package benchbridge

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchlaunch"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchworkspace"
)

const testPrincipal = "prn_0123456789abcdef0123"

func TestRegistryAcceptsAndValidatesPrincipalID(t *testing.T) {
	path, r := registryFixture(t)
	r.Profiles[0].PrincipalID = testPrincipal
	writeRegistry(t, path, r)
	got, _, err := readRegistry(path, r.NodeID)
	if err != nil || got.Profiles[0].PrincipalID != testPrincipal {
		t.Fatal("a profile naming its agent principal refused", err)
	}
	for _, bad := range []string{"prn_ABCDEF6789abcdef0123", "prn_0123456789abcdef012", "agt_0123456789abcdef0123", "prn_0123456789abcdef0123\n"} {
		r.Profiles[0].PrincipalID = bad
		writeRegistry(t, path, r)
		if _, _, err := readRegistry(path, r.NodeID); !errors.Is(err, ErrRegistry) {
			t.Fatalf("principal %q accepted: %v", bad, err)
		}
	}
}

// The hub writes the stage's principal through bench.registry.set; the status names it, an
// omitted principal keeps it, and a malformed one is refused with nothing written.
func TestRegistrySetWritesThePrincipal(t *testing.T) {
	path, r := registryFixture(t)
	m := &RegistryManager{Path: path, NodeID: r.NodeID}
	c := change(r, r.Profiles[0].BoardID)
	c.PrincipalID = testPrincipal
	got, err := m.Set(context.Background(), SetRequest{Profile: &c})
	if err != nil || got.Profiles[0].PrincipalID != testPrincipal {
		t.Fatalf("principal not written: %v %+v", err, got.Profiles)
	}
	kept, err := m.Set(context.Background(), SetRequest{Profile: ptr(change(r, r.Profiles[0].BoardID))})
	if err != nil || kept.Profiles[0].PrincipalID != testPrincipal {
		t.Fatal("an omitted principal did not keep the profile's", err)
	}
	before, _ := os.ReadFile(path)
	c.PrincipalID = "prn_nothex0000000000000"
	if _, err = m.Set(context.Background(), SetRequest{Profile: &c}); refusalCode(t, err) != "invalid_request" {
		t.Fatal("malformed principal not refused as invalid_request", err)
	}
	if after, _ := os.ReadFile(path); string(after) != string(before) {
		t.Fatal("a refused principal changed the registry")
	}
}

func remoteFeatures(features ...string) canned {
	list, _ := json.Marshal(features)
	return canned{200, []byte(`{"version":"superbench.remote.v1","operation":"remote_status","ok":true,"result":{"address":"10.0.0.5:2222",` +
		`"host_key_fingerprint":"SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG","remote":[],"certificates":[],"sessions":[],"features":` + string(list) + `}}`)}
}

// The spec names the stage's agent only when benchd advertises agent_principal and the profile
// has one; otherwise it, and so every request, is the bytes it always was.
func TestSpecNamesTheAgentPrincipalOnlyWhenBenchdTakesIt(t *testing.T) {
	for _, c := range []struct {
		name      string
		status    canned
		principal string
		want      string
	}{
		{"advertised", remoteFeatures("agent_principal", "labels"), testPrincipal, testPrincipal},
		{"labels only", remoteFeatures("labels"), testPrincipal, ""},
		{"no remote access", canned{404, []byte(`{"error":"not found"}`)}, testPrincipal, ""},
		{"profile without principal", remoteFeatures("agent_principal", "labels"), "", ""},
	} {
		h, fake := watchNode(t, benchlaunch.Mode)
		fake.answer(benchworkspace.PathRemoteStatus, c.status)
		_, prepare := prepareFixture(t)
		p := h.registry.Profiles[0]
		p.PrincipalID = c.principal
		spec, _, err := h.choose(context.Background(), prepare, p)
		if err != nil || spec.AgentPrincipal != c.want {
			t.Fatalf("%s: %v principal %q, want %q", c.name, err, spec.AgentPrincipal, c.want)
		}
		raw, _ := json.Marshal(spec)
		if c.want == "" && strings.Contains(string(raw), "agent_principal") {
			t.Fatalf("%s: the journaled spec changed: %s", c.name, raw)
		}
		create := string(createBytes(t, h, spec))
		if strings.Contains(create, "agent_principal") != (c.want != "") {
			t.Fatalf("%s: create bytes %s", c.name, create)
		}
	}
}
