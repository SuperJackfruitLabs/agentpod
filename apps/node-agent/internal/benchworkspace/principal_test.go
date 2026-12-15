package benchworkspace

import (
	"strings"
	"testing"
)

// agent_principal is optional on create, recover, lease, run and setup only, and is an agent
// principal exactly.
func TestAgentPrincipalField(t *testing.T) {
	bodies := map[string]string{
		"create":  `{"version":"superbench.v2","operation":"create","key":"k","repositories":[{"name":"a","repository":"/a","branch":"b","base":"main"}],"checkpoint_repository":"a","initialize":true,"request_id":"r"`,
		"recover": `{"version":"superbench.v2","operation":"recover","key":"k","repositories":[{"name":"a","repository":"/a","branch":"b"}],"source":{"repository":"/a","bench_id":"` + strings.Repeat("1", 32) + `","commit":"` + strings.Repeat("a", 40) + `","manifest_sha256":"` + strings.Repeat("c", 64) + `"},"initialize":true,"request_id":"r"`,
		"lease":   `{"version":"superbench.v2","operation":"lease","key":"k","holder":"h","request_id":"r"`,
		"run":     `{"version":"superbench.v2","operation":"run","key":"k","holder":"h","arguments":["/bin/true"],"request_id":"r"`,
		"setup":   `{"version":"superbench.v2","operation":"setup","key":"k","holder":"h","request_id":"r"`,
	}
	for op, body := range bodies {
		if _, err := Parse([]byte(body + `}`)); err != nil {
			t.Fatalf("%s fixture refused: %v", op, err)
		}
		r, err := Parse([]byte(body + `,"agent_principal":"prn_0123456789abcdef0123"}`))
		if err != nil || r.AgentPrincipal != "prn_0123456789abcdef0123" {
			t.Fatalf("%s with a principal refused: %v", op, err)
		}
		for _, bad := range []string{"", "prn_ABCDEF6789abcdef0123", "prn_0123456789abcdef012", "agt_0123456789abcdef0123"} {
			if _, err := Parse([]byte(body + `,"agent_principal":"` + bad + `"}`)); err == nil {
				t.Fatalf("%s accepted principal %q", op, bad)
			}
		}
	}
	for _, body := range []string{
		`{"version":"superbench.v2","operation":"checkpoint","key":"k","lease_token":"` + strings.Repeat("a", 32) + `"`,
		`{"version":"superbench.v2","operation":"release","key":"k","lease_token":"` + strings.Repeat("a", 32) + `"`,
		`{"version":"superbench.v2","operation":"status","key":"k"`,
	} {
		if _, err := Parse([]byte(body + `,"agent_principal":"prn_0123456789abcdef0123"}`)); err == nil {
			t.Fatal("principal accepted on", body)
		}
	}
}
