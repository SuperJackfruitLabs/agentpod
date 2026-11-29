package benchattach

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// readyFixture is a profile every preflight check passes for, with the Python probes faked.
func readyFixture(t *testing.T) *fixture {
	t.Helper()
	f := newFixture(t)
	f.m.HermesPython = func() (string, error) { return "/opt/hermes/.venv/bin/python", nil }
	f.m.MissingModules = func(context.Context, string, []string) ([]string, error) { return nil, nil }
	mustWrite(t, filepath.Join(f.profile, ".env"), "MATRIX_ACCESS_TOKEN=syt_x\nKIMI_API_KEY=sk-secret-value\n")
	return f
}

func byName(checks []PreflightCheck) map[string]PreflightCheck {
	out := map[string]PreflightCheck{}
	for _, c := range checks {
		out[c.Check] = c
	}
	return out
}

func TestPreflightAllReady(t *testing.T) {
	f := readyFixture(t)
	checks, err := f.m.Preflight(context.Background(), station, key)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{CheckTerminal, CheckCredentialFiles, CheckPlugin, CheckExtras, CheckModelKey} {
		c, ok := byName(checks)[name]
		if !ok || !c.OK || c.Warn {
			t.Fatalf("%s: %+v", name, c)
		}
	}
	if got := byName(checks)[CheckModelKey].Detail; got != ".env KIMI_API_KEY" {
		t.Fatalf("model credential detail = %q", got)
	}
}

// Each gap the first production remote stage hit, one at a time.
func TestPreflightNamesEachGap(t *testing.T) {
	t.Run("plugin missing", func(t *testing.T) {
		f := readyFixture(t)
		os.RemoveAll(filepath.Join(f.profile, "plugins"))
		c := byName(must(t, f))[CheckPlugin]
		if c.OK || !strings.Contains(c.Next, "apn hermes-live enable") {
			t.Fatalf("%+v", c)
		}
	})
	t.Run("plugin too old", func(t *testing.T) {
		f := readyFixture(t)
		installPlugin(t, f.profile, "0.3.0")
		if c := byName(must(t, f))[CheckPlugin]; c.OK || !strings.Contains(c.Detail, "0.3.1") {
			t.Fatalf("%+v", c)
		}
	})
	t.Run("extras missing", func(t *testing.T) {
		f := readyFixture(t)
		f.m.MissingModules = func(_ context.Context, _ string, mods []string) ([]string, error) {
			if strings.Join(mods, ",") != "acp,mcp" {
				t.Fatalf("modules asked = %v", mods)
			}
			return []string{"mcp"}, nil
		}
		c := byName(must(t, f))[CheckExtras]
		if c.OK || !strings.Contains(c.Detail, "cannot import mcp") || !strings.Contains(c.Next, "agent-client-protocol mcp") {
			t.Fatalf("%+v", c)
		}
	})
	t.Run("no hermes", func(t *testing.T) {
		f := readyFixture(t)
		f.m.HermesPython = func() (string, error) { return "", errors.New("hermes is not on this node's PATH") }
		if c := byName(must(t, f))[CheckExtras]; c.OK {
			t.Fatalf("%+v", c)
		}
	})
	t.Run("skill declares credential files", func(t *testing.T) {
		f := readyFixture(t)
		mustWrite(t, filepath.Join(f.profile, "skills", "productivity", "google-workspace", "SKILL.md"),
			"---\nname: google-workspace\nrequired_credential_files:\n  - google_token.json\n---\nbody\n")
		c := byName(must(t, f))[CheckCredentialFiles]
		if c.OK || !strings.Contains(c.Detail, "google-workspace") || !strings.Contains(c.Next, "skills-held") {
			t.Fatalf("%+v", c)
		}
	})
	t.Run("no model credential warns", func(t *testing.T) {
		f := readyFixture(t)
		mustWrite(t, filepath.Join(f.profile, ".env"), "MATRIX_ACCESS_TOKEN=syt_x\nKIMI_API_KEY=\n")
		c := byName(must(t, f))[CheckModelKey]
		if c.OK || !c.Warn {
			t.Fatalf("%+v", c)
		}
	})
	t.Run("terminal in use", func(t *testing.T) {
		f := readyFixture(t)
		mustWrite(t, filepath.Join(f.profile, "config.yaml"), strings.Replace(profileConfig, "backend: local", "backend: docker", 1))
		if c := byName(must(t, f))[CheckTerminal]; c.OK || c.Detail != "docker" {
			t.Fatalf("%+v", c)
		}
	})
}

func must(t *testing.T, f *fixture) []PreflightCheck {
	t.Helper()
	checks, err := f.m.Preflight(context.Background(), station, key)
	if err != nil {
		t.Fatal(err)
	}
	return checks
}

// The answer names credentials, never their values.
func TestPreflightNeverReturnsAValue(t *testing.T) {
	f := readyFixture(t)
	mustWrite(t, filepath.Join(f.profile, "auth.json"), `{"providers":{"openai-codex":{"tokens":{"access_token":"eyJ-secret"}}},"credential_pool":{"empty":{}}}`)
	raw, err := json.Marshal(PreflightReply{Checks: must(t, f)})
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{"sk-secret-value", "eyJ-secret", "syt_x"} {
		if strings.Contains(string(raw), secret) {
			t.Fatalf("the reply carries %q: %s", secret, raw)
		}
	}
	if got := byName(must(t, f))[CheckModelKey].Detail; got != ".env KIMI_API_KEY, auth.json openai-codex" {
		t.Fatalf("detail = %q", got)
	}
}

func TestPreflightVerb(t *testing.T) {
	f := readyFixture(t)
	h := NewHandler(nil, HandlerDeps{Root: f.m.Root, Manager: f.m, HarnessFor: func(k string) (string, error) {
		if k == key {
			return "hermes", nil
		}
		return "codex", nil
	}})
	call := func(params string) any {
		out, _, err := h.Handle(context.Background(), VerbPreflight, json.RawMessage(params), nil)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	if reply, ok := call(`{"stationId":"` + station + `","stationKey":"` + key + `"}`).(PreflightReply); !ok || len(reply.Checks) != 5 {
		t.Fatalf("reply = %#v", reply)
	}
	if r, ok := call(`{"stationId":"` + station + `","stationKey":"codex:x"}`).(Refused); !ok || r.Code != CodeHarnessUnsupported {
		t.Fatalf("non-Hermes = %#v", r)
	}
	if r, ok := call(`{"stationId":"` + station + `","stationKey":"` + key + `","extra":1}`).(Refused); !ok || r.Code != CodeInvalid {
		t.Fatalf("unknown field = %#v", r)
	}
}

// The real probe against this machine's python3, when there is one: a module that exists is not
// reported, one that does not is.
func TestMissingModulesRuns(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("posix only")
	}
	python, err := lookPython()
	if err != nil {
		t.Skip("no python3 on PATH")
	}
	missing, err := MissingModules(context.Background(), python, []string{"json", "agentpod_no_such_module"})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(missing, ",") != "agentpod_no_such_module" {
		t.Fatalf("missing = %v", missing)
	}
}

func TestHermesPythonReadsTheShebang(t *testing.T) {
	dir := t.TempDir()
	script := filepath.Join(dir, "hermes")
	mustWrite(t, script, "#!/opt/hermes-agent/.venv/bin/python\nimport sys\n")
	if err := os.Chmod(script, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	got, err := HermesPython()
	if err != nil || got != "/opt/hermes-agent/.venv/bin/python" {
		t.Fatalf("HermesPython() = %q, %v", got, err)
	}
}

func lookPython() (string, error) {
	for _, name := range []string{"python3", "python"} {
		if p, err := exec.LookPath(name); err == nil {
			return p, nil
		}
	}
	return "", errors.New("no python")
}
