package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/terminal"
)

// hostHandler is the node's terminal handler with the given access, over a workspace it returns.
func hostHandler(t *testing.T, access HostAccess) (Handler, string, *int) {
	t.Helper()
	t.Setenv("SHELL", "/bin/cat")
	workspace := t.TempDir()
	mgr := terminal.NewManager()
	t.Cleanup(mgr.Shutdown)
	resolved := 0
	resolver := WorkspaceFunc(func(string) (string, error) { resolved++; return workspace, nil })
	inner := HandlerFunc(func(context.Context, string, json.RawMessage, func(int, string, bool, string) error) (any, bool, error) {
		return map[string]any{"inner": true}, false, nil
	})
	return NewHostTerminalHandler(inner, resolver, mgr, nil, access), workspace, &resolved
}

func hostCall(h Handler, verb string, params any) (any, error) {
	raw, _ := json.Marshal(params)
	res, _, err := h.Handle(context.Background(), verb, raw, func(int, string, bool, string) error { return nil })
	return res, err
}

func TestTerminalOffRefusesAShellBeforeAnythingRuns(t *testing.T) {
	h, _, resolved := hostHandler(t, HostAccess{Terminal: false, FileWrites: true})
	for _, verb := range []string{"term.open", "term.attach"} {
		_, err := hostCall(h, verb, map[string]any{"key": "fake:s1", "sessionId": "x"})
		var disabled *DisabledError
		if !errors.As(err, &disabled) || disabled.Code != "terminal_disabled" {
			t.Fatalf("%s with the terminal off: err = %v, want terminal_disabled", verb, err)
		}
	}
	if *resolved != 0 {
		t.Errorf("a refused verb still resolved a workspace %d time(s)", *resolved)
	}
	// File writes are a separate setting and stay allowed.
	if _, err := hostCall(h, "fs.write", map[string]any{"key": "fake:s1", "path": "a.txt", "content": "x", "encoding": "utf8"}); err != nil {
		t.Fatalf("fs.write with only the terminal off: %v", err)
	}
}

func TestFileWritesOffRefusesEveryFileChange(t *testing.T) {
	h, workspace, resolved := hostHandler(t, HostAccess{Terminal: true, FileWrites: false})
	if err := os.WriteFile(filepath.Join(workspace, "keep.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	calls := map[string]any{
		"fs.write":  map[string]any{"key": "fake:s1", "path": "new.txt", "content": "x", "encoding": "utf8"},
		"fs.mkdir":  map[string]any{"key": "fake:s1", "path": "newdir"},
		"fs.move":   map[string]any{"key": "fake:s1", "from": "keep.txt", "to": "moved.txt"},
		"fs.delete": map[string]any{"key": "fake:s1", "path": "keep.txt", "recursive": true},
	}
	for verb, params := range calls {
		_, err := hostCall(h, verb, params)
		var disabled *DisabledError
		if !errors.As(err, &disabled) || disabled.Code != "file_writes_disabled" {
			t.Fatalf("%s with file writes off: err = %v, want file_writes_disabled", verb, err)
		}
	}
	if *resolved != 0 {
		t.Errorf("a refused verb still resolved a workspace %d time(s)", *resolved)
	}
	entries, err := os.ReadDir(workspace)
	if err != nil || len(entries) != 1 || entries[0].Name() != "keep.txt" {
		t.Fatalf("the workspace changed: %v %v", entries, err)
	}
	// The terminal is a separate setting and stays allowed.
	res, err := hostCall(h, "term.open", map[string]any{"key": "fake:s1", "cols": 80, "rows": 24})
	if err != nil {
		t.Fatalf("term.open with only file writes off: %v", err)
	}
	if id, _ := res.(map[string]any)["sessionId"].(string); id == "" {
		t.Fatalf("term.open result = %v", res)
	}
}

// Reads, health and everything else the handler does not own still reach the inner handler.
func TestHostAccessOffLeavesOtherVerbsAlone(t *testing.T) {
	h, _, _ := hostHandler(t, HostAccess{})
	res, err := hostCall(h, "fs.read", map[string]any{"key": "fake:s1", "path": "a.txt"})
	if err != nil || res.(map[string]any)["inner"] != true {
		t.Fatalf("fs.read = (%v, %v), want it delegated", res, err)
	}
}

// The hub closes a terminal socket with the refusal as the close reason, which holds 123 bytes.
func TestRefusalsFitAWebSocketCloseReason(t *testing.T) {
	for _, e := range []*DisabledError{ErrTerminalDisabled, ErrFileWritesDisabled} {
		if n := len(e.Error()); n > 123 {
			t.Errorf("%s is %d bytes, over 123", e.Code, n)
		}
	}
}
