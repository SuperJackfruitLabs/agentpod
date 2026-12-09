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
	f.m.HermesRuntime = func(context.Context) (HermesRuntime, error) {
		return HermesRuntime{Python: "/opt/hermes/.venv/bin/python", How: "the interpreter in hermes's shebang"}, nil
	}
	f.m.MissingModules = func(context.Context, HermesRuntime, []string) ([]string, error) { return nil, nil }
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
	for _, name := range []string{CheckTerminal, CheckMountedFiles, CheckPlugin, CheckExtras, CheckModelKey} {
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
		for _, v := range []string{"0.3.0", "0.2.0"} {
			f := readyFixture(t)
			installPlugin(t, f.profile, v)
			if c := byName(must(t, f))[CheckPlugin]; c.OK || !strings.Contains(c.Detail, v+" is installed") || !strings.Contains(c.Detail, "0.3.1") {
				t.Fatalf("%s: %+v", v, c)
			}
		}
	})
	t.Run("plugin newer, compared by number", func(t *testing.T) {
		f := readyFixture(t)
		installPlugin(t, f.profile, "0.3.10")
		if c := byName(must(t, f))[CheckPlugin]; !c.OK {
			t.Fatalf("%+v", c)
		}
	})
	t.Run("extras missing", func(t *testing.T) {
		f := readyFixture(t)
		f.m.MissingModules = func(_ context.Context, _ HermesRuntime, mods []string) ([]string, error) {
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
		f.m.HermesRuntime = func(context.Context) (HermesRuntime, error) {
			return HermesRuntime{}, errors.New("hermes is not on this node's PATH")
		}
		if c := byName(must(t, f))[CheckExtras]; c.OK {
			t.Fatalf("%+v", c)
		}
	})
	t.Run("skill declares credential files", func(t *testing.T) {
		f := readyFixture(t)
		mustWrite(t, filepath.Join(f.profile, "skills", "productivity", "google-workspace", "SKILL.md"),
			"---\nname: google-workspace\nrequired_credential_files:\n  - google_token.json\n---\nbody\n")
		c := byName(must(t, f))[CheckMountedFiles]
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
	if reply, ok := call(`{"stationId":"` + station + `","stationKey":"` + key + `"}`).(PreflightReply); !ok || len(reply.Checks) != 6 {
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
	python := needPython(t)
	missing, err := MissingModules(context.Background(), HermesRuntime{Python: python}, []string{"json", "agentpod_no_such_module"})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(missing, ",") != "agentpod_no_such_module" {
		t.Fatalf("missing = %v", missing)
	}
}

// (b) An older Hermes whose `hermes` is itself a Python script: its shebang's interpreter, and the
// launcher is never run.
func TestHermesRuntimeReadsAPythonShebang(t *testing.T) {
	python := needPython(t)
	dir := t.TempDir()
	launcher(t, dir, "#!"+python+"\nimport sys\nsys.exit('the launcher ran')\n")
	rt, err := FindHermesRuntime(context.Background())
	if err != nil || rt.Python != python || rt.Bootstrap != "" || !strings.Contains(rt.How, "shebang") {
		t.Fatalf("FindHermesRuntime() = %+v, %v", rt, err)
	}
	missing, err := MissingModules(context.Background(), rt, []string{"json", "agentpod_no_such_module"})
	if err != nil || strings.Join(missing, ",") != "agentpod_no_such_module" {
		t.Fatalf("missing = %v, %v", missing, err)
	}
}

// (a) A launcher that is a chain of sh scripts: its shebang is /bin/sh, and only the runtime it
// prints for --print-runtime-command, with its bootstrap, can import the extras. The check runs
// from /, and the node's other variables do not reach it.
func TestHermesRuntimeAsksAShLauncher(t *testing.T) {
	python := needPython(t)
	dir := t.TempDir()
	deps := filepath.Join(dir, "deps")
	for _, m := range []string{"acp", "mcp"} {
		mustWrite(t, filepath.Join(deps, m, "__init__.py"), "")
	}
	bootstrap := "import os, sys, runpy; assert os.getcwd() == '/', os.getcwd(); " +
		"assert 'AGENTPOD_PREFLIGHT_SECRET' not in os.environ, 'the node environment leaked'; " +
		"sys.path.insert(0, " + pyString(deps) + "); "
	runtimeCommand(t, dir, python, bootstrap)
	t.Setenv("AGENTPOD_PREFLIGHT_SECRET", "x")

	rt, err := FindHermesRuntime(context.Background())
	if err != nil || rt.Python != python || rt.Bootstrap != bootstrap || !strings.Contains(rt.How, "--print-runtime-command") {
		t.Fatalf("FindHermesRuntime() = %+v, %v", rt, err)
	}

	f := readyFixture(t)
	f.m.HermesRuntime, f.m.MissingModules = nil, nil
	c := byName(must(t, f))[CheckExtras]
	if !c.OK || !strings.Contains(c.Detail, python+" imports acp, mcp") || !strings.Contains(c.Detail, "--print-runtime-command") {
		t.Fatalf("%+v", c)
	}

	// Without the bootstrap's environment, the same interpreter cannot import them.
	missing, err := MissingModules(context.Background(), HermesRuntime{Python: python}, requiredModules)
	if err != nil || strings.Join(missing, ",") != "acp,mcp" {
		t.Fatalf("missing without bootstrap = %v, %v", missing, err)
	}
}

// A runtime that cannot run, or a launcher that prints something else, is a failing check that
// says why, and nothing it printed runs.
func TestHermesRuntimeFailures(t *testing.T) {
	python := needPython(t)
	t.Run("sh launcher without the flag", func(t *testing.T) {
		dir := t.TempDir()
		launcher(t, dir, "#!/bin/sh\necho 'hermes: error: unrecognized arguments' >&2\nexit 2\n")
		_, err := FindHermesRuntime(context.Background())
		if err == nil || !strings.Contains(err.Error(), "does not answer --print-runtime-command") ||
			!strings.Contains(err.Error(), "unrecognized arguments") {
			t.Fatalf("err = %v", err)
		}
	})
	printed := func(t *testing.T, out string) error {
		dir := t.TempDir()
		// An executable bin/python3 under the working directory: a relative path that would run.
		t.Chdir(dir)
		mustWrite(t, filepath.Join(dir, "bin", "python3"), "#!/bin/sh\n")
		if err := os.Chmod(filepath.Join(dir, "bin", "python3"), 0o755); err != nil {
			t.Fatal(err)
		}
		mustWrite(t, filepath.Join(dir, "out.json"), out)
		launcher(t, dir, "#!/bin/sh\nexec /bin/cat "+filepath.Join(dir, "out.json")+"\n")
		_, err := FindHermesRuntime(context.Background())
		return err
	}
	tail := "runpy.run_module('" + probeModule + "', run_name='__main__', alter_sys=True)"
	notExec := filepath.Join(t.TempDir(), "python3")
	mustWrite(t, notExec, "#!/bin/sh\n")
	for name, out := range map[string]string{
		"relative interpreter": jsonList("bin/python3", "-I", "-c", tail),
		"not executable":       jsonList(notExec, "-I", "-c", tail),
		"missing interpreter":  jsonList("/nonexistent/python3", "-I", "-c", tail),
		"other shape":          jsonList(python, "-c", tail),
		"other module":         jsonList(python, "-I", "-c", "runpy.run_module('hermes_cli.main', run_name='__main__', alter_sys=True)"),
		"not json":             "/usr/bin/python3 -I -c x",
		"too much output":      jsonList(python, "-I", "-c", tail) + strings.Repeat(" ", probeOutputLimit),
	} {
		t.Run(name, func(t *testing.T) {
			if err := printed(t, out); err == nil {
				t.Fatal("accepted")
			}
		})
	}
	t.Run("bootstrap fails", func(t *testing.T) {
		_, err := MissingModules(context.Background(), HermesRuntime{Python: python, Bootstrap: "import sys; sys.exit('no deps env'); "}, requiredModules)
		if err == nil || !strings.Contains(err.Error(), "no deps env") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("bootstrap never runs the check", func(t *testing.T) {
		_, err := MissingModules(context.Background(), HermesRuntime{Python: python, Bootstrap: "import sys; sys.exit(0); "}, requiredModules)
		if err == nil || !strings.Contains(err.Error(), "did not finish") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("failing runtime fails the check", func(t *testing.T) {
		dir := t.TempDir()
		runtimeCommand(t, dir, python, "import sys; sys.exit('broken runtime'); ")
		f := readyFixture(t)
		f.m.HermesRuntime, f.m.MissingModules = nil, nil
		if c := byName(must(t, f))[CheckExtras]; c.OK || !strings.Contains(c.Detail, "broken runtime") {
			t.Fatalf("%+v", c)
		}
	})
}

// What Hermes 0.21.5 prints for --print-runtime-command --module M, its interpreter moved to a
// temporary file: the bootstrap is kept up to the statement that would run M.
func TestParseRuntimeCommandReadsHermesOutput(t *testing.T) {
	python := filepath.Join(t.TempDir(), "python3")
	mustWrite(t, python, "#!/bin/sh\n")
	if err := os.Chmod(python, 0o755); err != nil {
		t.Fatal(err)
	}
	bootstrap := "import os, sys, runpy; os.environ.pop('PYTHONHOME', None); os.environ.pop('PYTHONPATH', None); " +
		"os.environ.pop('VIRTUAL_ENV', None); sys.path.insert(0, '/usr/local/lib/hermes-agent'); sys._hermes_pin_default_home = True; " +
		"import hermes_bootstrap; os.environ.get('HERMES_HOME') or os.environ.__setitem__('HERMES_HOME', " +
		"str(__import__('hermes_constants').get_default_hermes_root())); "
	out := jsonList(python, "-I", "-c", bootstrap+"runpy.run_module('"+probeModule+"', run_name='__main__', alter_sys=True)") + "\n"
	rt, err := parseRuntimeCommand([]byte(out))
	if err != nil || rt.Python != python || rt.Bootstrap != bootstrap {
		t.Fatalf("parseRuntimeCommand = %+v, %v", rt, err)
	}
}

// launcher puts an executable `hermes` with body in dir and makes dir the node's PATH.
func launcher(t *testing.T, dir, body string) {
	t.Helper()
	script := filepath.Join(dir, "hermes")
	mustWrite(t, script, body)
	if err := os.Chmod(script, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
}

// runtimeCommand installs a sh launcher that answers --print-runtime-command --module M the way
// Hermes does, with python and bootstrap.
func runtimeCommand(t *testing.T, dir, python, bootstrap string) {
	t.Helper()
	tail := "runpy.run_module('" + probeModule + "', run_name='__main__', alter_sys=True)"
	mustWrite(t, filepath.Join(dir, "runtime.json"), jsonList(python, "-I", "-c", bootstrap+tail))
	launcher(t, dir, "#!/bin/sh\n"+
		"[ \"$1\" = --print-runtime-command ] && [ \"$2\" = --module ] && [ \"$3\" = "+probeModule+" ] || exit 2\n"+
		"exec /bin/cat "+filepath.Join(dir, "runtime.json")+"\n")
}

func jsonList(items ...string) string {
	b, _ := json.Marshal(items)
	return string(b)
}

func pyString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func needPython(t *testing.T) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("posix only")
	}
	python, err := lookPython()
	if err != nil {
		t.Skip("no python3 on PATH")
	}
	return python
}

func lookPython() (string, error) {
	for _, name := range []string{"python3", "python"} {
		if p, err := exec.LookPath(name); err == nil {
			return p, nil
		}
	}
	return "", errors.New("no python")
}
