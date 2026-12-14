package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func runNB(t *testing.T, _ map[string]string, args ...string) (int, string, string) {
	t.Helper()
	var o, e bytes.Buffer
	code := forgeAPICmdWith(append([]string{"node-broker"}, args...), &o, &e, forgeAPIDeps{})
	return code, o.String(), e.String()
}

func TestNodeBrokerRegisterShowUnregister(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nb.json")
	cmd := "sudo -n -u stk env STK_HOME=/var/lib/stk STK_CONFIG=/etc/stk/supertoolkit.yaml /usr/local/bin/stk"
	code, out, errOut := runNB(t, nil, "register", "--service", "forge", "--stk-command", cmd, "--config", path)
	if code != 0 || !strings.Contains(out, "registered node broker") {
		t.Fatalf("register = %d %q %q", code, out, errOut)
	}
	st, err := os.Stat(path)
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("file mode = %v, %v", st, err)
	}
	code, out, _ = runNB(t, nil, "show", "--config", path)
	if code != 0 || !strings.Contains(out, "service:     forge") || !strings.Contains(out, cmd) {
		t.Fatalf("show = %d %q", code, out)
	}
	if code, out, _ = runNB(t, nil, "unregister", "--config", path); code != 0 {
		t.Fatalf("unregister = %d %q", code, out)
	}
	if code, out, _ = runNB(t, nil, "show", "--config", path); code != 0 || !strings.Contains(out, "no node broker registered") {
		t.Fatalf("show after = %d %q", code, out)
	}
}

func TestNodeBrokerRegisterRefusesAnEmptyOrShellyPrefix(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nb.json")
	for _, c := range []string{"", "   ", "stk; id", "'stk' x"} {
		if code, _, _ := runNB(t, nil, "register", "--service", "forge", "--stk-command", c, "--config", path); code != 2 {
			t.Fatalf("prefix %q: code %d", c, code)
		}
	}
	if code, _, _ := runNB(t, nil, "register", "--stk-command", "stk", "--config", path); code != 2 {
		t.Fatalf("no service: code %d", code)
	}
	if _, err := os.Stat(path); err == nil {
		t.Fatal("a refused register wrote the file")
	}
}
