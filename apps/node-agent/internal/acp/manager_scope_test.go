package acp

import (
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// scopeRecorder is a LaunchScope that counts its calls and releases.
type scopeRecorder struct {
	calls, released atomic.Int32
	env             []string
	err             error
}

func (r *scopeRecorder) scope(string) ([]string, func(), error) {
	r.calls.Add(1)
	if r.err != nil {
		return nil, nil, r.err
	}
	return r.env, func() { r.released.Add(1) }, nil
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// The scope's env reaches the process, after the caller's, and release runs once the process has
// been reaped, not before.
func TestLaunchScopeEnvReachesTheProcessAndReleasesAfterExit(t *testing.T) {
	m := NewManager()
	defer m.Shutdown()
	r := &scopeRecorder{env: []string{"TMPDIR=/short/one"}}
	m.SetLaunchScope(r.scope)

	s, err := m.Open("hermes:a-long-profile-name", "", []string{"/bin/sh", "-c", `read _; printf 'tmp=[%s]\n' "$TMPDIR"`},
		t.TempDir(), []string{"TMPDIR=/from/caller"})
	if err != nil {
		t.Fatal(err)
	}
	got := make(chan string, 16)
	unsub := s.Subscribe(func(c []byte) { got <- string(c) })
	defer unsub()
	if r.released.Load() != 0 {
		t.Fatal("released while the process runs")
	}
	if err := s.Write([]byte("\n")); err != nil {
		t.Fatal(err)
	}
	var out string
	waitFor(t, "the child's output", func() bool {
		select {
		case c := <-got:
			out += c
		default:
		}
		return strings.Contains(out, "\n")
	})
	if !strings.Contains(out, "tmp=[/short/one]") {
		t.Fatalf("child saw %q, want the scope's TMPDIR", out)
	}
	waitFor(t, "release after exit", func() bool { return r.released.Load() == 1 })
	if r.calls.Load() != 1 {
		t.Fatalf("scope called %d times", r.calls.Load())
	}
}

// An Open that joins a live session starts no process, so its scope is never asked for.
func TestLaunchScopeNotCalledWhenAnOpenJoinsALiveSession(t *testing.T) {
	m := NewManager()
	r := &scopeRecorder{}
	m.SetLaunchScope(r.scope)
	dir := t.TempDir()
	a, err := m.Open("hermes:x", "tab", []string{"/bin/cat"}, dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	b, err := m.Open("hermes:x", "tab", []string{"/bin/cat"}, dir, nil)
	if err != nil || a != b {
		t.Fatalf("second open = %v, %v", b, err)
	}
	if r.calls.Load() != 1 {
		t.Fatalf("scope called %d times for one process", r.calls.Load())
	}
	m.Shutdown()
	if r.released.Load() != 1 {
		t.Fatalf("released %d times after shutdown", r.released.Load())
	}
}

// A start that fails releases at once; a scope error refuses the open and starts nothing.
func TestLaunchScopeReleasedWhenTheStartFails(t *testing.T) {
	m := NewManager()
	defer m.Shutdown()
	r := &scopeRecorder{}
	m.SetLaunchScope(r.scope)
	if _, err := m.Open("hermes:x", "", []string{"/nonexistent/hermes"}, t.TempDir(), nil); err == nil {
		t.Fatal("open of a missing binary succeeded")
	}
	if r.calls.Load() != 1 || r.released.Load() != 1 {
		t.Fatalf("calls %d, released %d; want 1, 1", r.calls.Load(), r.released.Load())
	}

	refused := &scopeRecorder{err: errors.New("no room")}
	m.SetLaunchScope(refused.scope)
	dir := t.TempDir()
	if _, err := m.Open("hermes:y", "", []string{"/bin/cat"}, dir, nil); err == nil || !strings.Contains(err.Error(), "no room") {
		t.Fatalf("open = %v, want the scope's error", err)
	}
	// The refused open gave its workspace back: an open without the scope gets it.
	m.SetLaunchScope(nil)
	s, err := m.Open("hermes:y", "", []string{"/bin/cat"}, dir, nil)
	if err != nil {
		t.Fatalf("workspace still held after a refused open: %v", err)
	}
	_ = m.Close(s.ID())
}
