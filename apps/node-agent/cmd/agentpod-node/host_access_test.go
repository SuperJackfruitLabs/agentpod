package main

import (
	"testing"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/config"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/descriptor"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/gateway"
)

// accessStation answers Harness and Detect, which is all DetectAll asks.
type accessStation struct{ descriptor.Descriptor }

func (accessStation) Harness() string { return "fake" }
func (accessStation) Detect() ([]descriptor.Station, error) {
	return []descriptor.Station{{Key: "fake:s1", Harness: "fake", Capabilities: []string{"health", "fs.read", "fs.write", "terminal"}}}, nil
}

func advertised(t *testing.T, reg *descriptor.Registry) map[string]bool {
	t.Helper()
	stations := reg.DetectAll()
	if len(stations) != 1 {
		t.Fatalf("stations = %v", stations)
	}
	out := map[string]bool{}
	for _, c := range stations[0].Capabilities {
		out[c] = true
	}
	return out
}

func yes() *bool { v := true; return &v }
func no() *bool  { v := false; return &v }

// A node running as root with nothing set refuses the terminal and file writes and advertises
// neither; one not running as root keeps both; an explicit setting wins in both directions.
func TestHostAccessForNode(t *testing.T) {
	cases := []struct {
		name   string
		cfg    config.Config
		asRoot bool
		want   gateway.HostAccess
	}{
		{"root, unset", config.Config{}, true, gateway.HostAccess{}},
		{"not root, unset", config.Config{}, false, gateway.HostAccess{Terminal: true, FileWrites: true}},
		{"root, both on", config.Config{Terminal: yes(), FileWrites: yes()}, true, gateway.HostAccess{Terminal: true, FileWrites: true}},
		{"root, terminal on only", config.Config{Terminal: yes()}, true, gateway.HostAccess{Terminal: true}},
		{"not root, writes off", config.Config{FileWrites: no()}, false, gateway.HostAccess{Terminal: true}},
		{"not root, both off", config.Config{Terminal: no(), FileWrites: no()}, false, gateway.HostAccess{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reg := descriptor.NewRegistry()
			reg.Register(accessStation{})
			got := hostAccessFor(tc.cfg, tc.asRoot, reg)
			if got != tc.want {
				t.Fatalf("access = %+v, want %+v", got, tc.want)
			}
			caps := advertised(t, reg)
			if caps["terminal"] != tc.want.Terminal || caps["fs.write"] != tc.want.FileWrites {
				t.Errorf("advertised terminal=%v fs.write=%v, want %v/%v", caps["terminal"], caps["fs.write"], tc.want.Terminal, tc.want.FileWrites)
			}
			if !caps["fs.read"] || !caps["health"] {
				t.Errorf("reads or health were withheld: %v", caps)
			}
		})
	}
}
