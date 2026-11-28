package config

import (
	"encoding/json"
	"testing"
)

// Unset: off for a node running as root, on for any other. An explicit setting wins either way.
func TestHostAccessDefaultsFollowHowTheNodeRuns(t *testing.T) {
	cases := []struct {
		name   string
		json   string
		asRoot bool
		want   bool
	}{
		{"unset, root", `{}`, true, false},
		{"unset, not root", `{}`, false, true},
		{"true, root", `{"terminal":true,"fileWrites":true}`, true, true},
		{"false, not root", `{"terminal":false,"fileWrites":false}`, false, false},
		{"true, not root", `{"terminal":true,"fileWrites":true}`, false, true},
		{"false, root", `{"terminal":false,"fileWrites":false}`, true, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var c Config
			if err := json.Unmarshal([]byte(tc.json), &c); err != nil {
				t.Fatal(err)
			}
			if got := c.TerminalAllowed(tc.asRoot); got != tc.want {
				t.Errorf("TerminalAllowed = %v, want %v", got, tc.want)
			}
			if got := c.FileWritesAllowed(tc.asRoot); got != tc.want {
				t.Errorf("FileWritesAllowed = %v, want %v", got, tc.want)
			}
		})
	}
}

// The two settings are separate: one being set says nothing about the other.
func TestHostAccessSettingsAreIndependent(t *testing.T) {
	var c Config
	if err := json.Unmarshal([]byte(`{"fileWrites":true}`), &c); err != nil {
		t.Fatal(err)
	}
	if c.TerminalAllowed(true) {
		t.Error("terminal allowed on a root node by the fileWrites setting")
	}
	if !c.FileWritesAllowed(true) {
		t.Error("fileWrites: true did not allow file writes on a root node")
	}
}
