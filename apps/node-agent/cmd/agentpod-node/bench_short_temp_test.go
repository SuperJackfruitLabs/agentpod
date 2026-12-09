package main

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/acp"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchattach"
)

// The node's wiring: the start sweeps what a previous run left, and a remote bench session of a
// long-named profile is launched with a short TMPDIR.
func TestScopeBenchSessionsSweepsAndScopesTheLaunch(t *testing.T) {
	home, err := os.MkdirTemp("/tmp", "h")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(home) })
	root := t.TempDir()
	journal := `{"version":1,"state":"attached","station_id":"st_long","station_key":"hermes:a-long-profile-name",` +
		`"profile_dir":"/home/agentpod/.hermes/profiles/a-long-profile-name","valid_before":"2999-01-01T00:00:00Z"}`
	if err := os.MkdirAll(filepath.Join(root, "bench-attachments"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "bench-attachments", "st_long.json"), []byte(journal), 0o600); err != nil {
		t.Fatal(err)
	}
	stale := filepath.Join(home, benchattach.ShortTempDir, "0123456789ab")
	if err := os.MkdirAll(stale, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Dir(stale), 0o700); err != nil {
		t.Fatal(err)
	}

	mgr := acp.NewManager()
	defer mgr.Shutdown()
	scopeBenchSessions(mgr, benchattach.Manager{Root: root, TempHome: home, Getenv: func(string) string { return "" }})
	if _, err := os.Lstat(stale); !os.IsNotExist(err) {
		t.Fatalf("the start did not sweep %s", stale)
	}

	out := filepath.Join(t.TempDir(), "tmpdir")
	s, err := mgr.Open("hermes:a-long-profile-name", "", []string{"/bin/sh", "-c", `printf %s "$TMPDIR" > "$0"`, out}, t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	s.OnExit(func(string) { close(done) })
	<-done
	got, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Dir(string(got)) != filepath.Join(home, benchattach.ShortTempDir) {
		t.Fatalf("TMPDIR = %q, want a short temp dir under %s", got, home)
	}
}
