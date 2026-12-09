package benchattach

// `bench.remote.preflight`: what attach and the turn after it need from the station's Hermes,
// checked ahead of the first card. It reads and changes nothing a live attachment uses, so
// `fleet bench doctor` may ask it at any time. Every check names what to fix; no check reports a
// secret's value, only the names of the variables or files it found.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

// PreflightCapability is advertised by a node that answers bench.remote.preflight.
const PreflightCapability = "bench.remote.preflight"

// VerbPreflight is the doctor's read-only check of a station before a remote stage.
const VerbPreflight = "bench.remote.preflight"

// Check names, stable on the wire (the hub prints them as "station: <name>").
const (
	CheckTerminal     = "terminal backend"
	CheckMountedFiles = "credential files"
	CheckPlugin       = "agentpod-live plugin"
	CheckExtras       = "Hermes ACP and MCP extras"
	CheckModelKey     = "model credential"
	CheckSSHSocket    = "SSH control socket path"
)

// PreflightCheck is one line of the answer. Warn marks a check the node cannot be sure of: it
// reports, it does not fail the stage.
type PreflightCheck struct {
	Check  string `json:"check"`
	OK     bool   `json:"ok"`
	Detail string `json:"detail"`
	Next   string `json:"next,omitempty"`
	Warn   bool   `json:"warn,omitempty"`
}

// PreflightReply is bench.remote.preflight's answer.
type PreflightReply struct {
	Checks []PreflightCheck `json:"checks"`
}

// requiredModules are what `hermes acp` imports for a remote bench turn: the ACP server
// (agent-client-protocol) and the MCP client the board tools need.
var requiredModules = []string{"acp", "mcp"}

const (
	pythonProbeTimeout = 30 * time.Second
	// probeOutputLimit bounds what the node reads from the launcher and the probe, each stream.
	probeOutputLimit = 64 << 10
	// probeModule is the module name given to --print-runtime-command. It never runs: the
	// command's last statement, which would run it, is replaced by the probe.
	probeModule = "agentpod_preflight_probe"
)

// HermesRuntime is how the station's Hermes runs Python. Bootstrap, when set, is code Hermes runs
// ahead of its own module (it selects the dependency environment); the probe runs after it.
type HermesRuntime struct {
	Python    string
	Bootstrap string
	// How says where Python came from, for the check's detail.
	How string
}

// FindHermesRuntime finds the Python the station's `hermes` really runs, as the node resolves
// `hermes` for ACP. A launcher whose shebang names a Python interpreter (an older Hermes) runs
// under that interpreter. Otherwise, as for a launcher that is a chain of sh scripts, the
// launcher is asked: `hermes --print-runtime-command --module M` prints the exact
// [PYTHON, -I, -c, BOOTSTRAP] it would exec. Only that shape is accepted, and PYTHON must be an
// absolute path to an executable file.
func FindHermesRuntime(ctx context.Context) (HermesRuntime, error) {
	bin, err := exec.LookPath("hermes")
	if err != nil {
		return HermesRuntime{}, fmt.Errorf("hermes is not on this node's PATH")
	}
	real, err := filepath.EvalSymlinks(bin)
	if err != nil {
		return HermesRuntime{}, fmt.Errorf("resolving %s: %w", bin, err)
	}
	shebang, err := readShebang(real)
	if err != nil {
		return HermesRuntime{}, err
	}
	if python, ok := shebangPython(shebang); ok {
		return HermesRuntime{Python: python, How: "the interpreter in " + real + "'s shebang"}, nil
	}
	ctx, cancel := context.WithTimeout(ctx, pythonProbeTimeout)
	defer cancel()
	out, err := runBounded(ctx, bin, []string{"--print-runtime-command", "--module", probeModule}, "")
	if err != nil {
		return HermesRuntime{}, fmt.Errorf("%s starts with %q, not a Python interpreter, and does not answer --print-runtime-command: %w",
			real, strings.TrimSpace(shebang), err)
	}
	rt, err := parseRuntimeCommand(out)
	if err != nil {
		return HermesRuntime{}, fmt.Errorf("%s --print-runtime-command: %w", real, err)
	}
	rt.How = "the runtime " + real + " launches (--print-runtime-command)"
	return rt, nil
}

// readShebang returns the launcher's first line, at most a few hundred bytes of it.
func readShebang(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", fmt.Errorf("reading %s: %w", path, err)
	}
	defer f.Close()
	buf := make([]byte, 512)
	n, _ := io.ReadFull(f, buf)
	line, _, _ := strings.Cut(string(buf[:n]), "\n")
	return line, nil
}

// shebangPython is the interpreter a `#!` line names when it is a Python one that exists.
func shebangPython(line string) (string, bool) {
	if !strings.HasPrefix(line, "#!") {
		return "", false
	}
	fields := strings.Fields(strings.TrimPrefix(line, "#!"))
	if len(fields) == 0 {
		return "", false
	}
	interp := fields[0]
	if filepath.Base(interp) == "env" && len(fields) > 1 {
		p, err := exec.LookPath(fields[1])
		if err != nil {
			return "", false
		}
		interp = p
	}
	if !strings.HasPrefix(filepath.Base(interp), "python") || executableFile(interp) != nil {
		return "", false
	}
	return interp, true
}

// parseRuntimeCommand accepts only [PYTHON, "-I", "-c", BOOTSTRAP], BOOTSTRAP ending in the
// statement that runs probeModule, and PYTHON an absolute path to an executable file. The
// bootstrap is kept without that statement.
func parseRuntimeCommand(out []byte) (HermesRuntime, error) {
	var cmd []string
	if err := json.Unmarshal(bytes.TrimSpace(out), &cmd); err != nil {
		return HermesRuntime{}, fmt.Errorf("it did not print a JSON list of strings")
	}
	tail := "runpy.run_module('" + probeModule + "', run_name='__main__', alter_sys=True)"
	if len(cmd) != 4 || cmd[1] != "-I" || cmd[2] != "-c" || !strings.HasSuffix(cmd[3], tail) {
		return HermesRuntime{}, fmt.Errorf("it printed a command that is not the [PYTHON, -I, -c, BOOTSTRAP] this node knows")
	}
	python := cmd[0]
	if !filepath.IsAbs(python) || filepath.Clean(python) != python || strings.ContainsAny(python, "\x00\r\n") {
		return HermesRuntime{}, fmt.Errorf("it printed %q, not a clean absolute path", python)
	}
	if err := executableFile(python); err != nil {
		return HermesRuntime{}, err
	}
	if strings.ContainsRune(cmd[3], 0) {
		return HermesRuntime{}, fmt.Errorf("its bootstrap holds a NUL byte")
	}
	return HermesRuntime{Python: python, Bootstrap: strings.TrimSuffix(cmd[3], tail)}, nil
}

// executableFile is nil when path (after symlinks) is a regular file someone may execute.
func executableFile(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0o111 == 0 {
		return fmt.Errorf("%s is not an executable file", path)
	}
	return nil
}

var moduleName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$`)

const (
	probeMissing = "agentpod-preflight-missing:"
	probeDone    = "agentpod-preflight-done"
)

// MissingModules imports each module in Hermes's Python, after Hermes's own bootstrap when it
// has one, and returns the ones that fail. The probe is fixed and goes in on stdin; the module
// names are checked and written into it as literals.
func MissingModules(ctx context.Context, rt HermesRuntime, modules []string) ([]string, error) {
	for _, m := range modules {
		if !moduleName.MatchString(m) {
			return nil, fmt.Errorf("%q is not a module name", m)
		}
	}
	list, _ := json.Marshal(modules)
	probe := "import importlib\nfor m in " + string(list) + ":\n    try:\n        importlib.import_module(m)\n" +
		"    except Exception:\n        print('" + probeMissing + "' + m)\nprint('" + probeDone + "')\n"
	args := []string{"-I", "-"}
	if rt.Bootstrap != "" {
		args = []string{"-I", "-c", rt.Bootstrap + "exec(__import__('sys').stdin.read())"}
	}
	ctx, cancel := context.WithTimeout(ctx, pythonProbeTimeout)
	defer cancel()
	out, err := runBounded(ctx, rt.Python, args, probe)
	if err != nil {
		return nil, fmt.Errorf("running %s: %w", rt.Python, err)
	}
	var missing []string
	done := false
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if m, ok := strings.CutPrefix(line, probeMissing); ok {
			missing = append(missing, m)
		} else if line == probeDone {
			done = true
		}
	}
	if !done {
		return nil, fmt.Errorf("running %s: the import check did not finish", rt.Python)
	}
	return missing, nil
}

// probeEnvKeys are the only variables of the node's environment a probe inherits: what a
// launcher needs to find its home and its tools. Nothing else the node holds reaches it.
var probeEnvKeys = []string{"HOME", "PATH", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR"}

func probeEnv() []string {
	var env []string
	for _, k := range probeEnvKeys {
		if v, ok := os.LookupEnv(k); ok {
			env = append(env, k+"="+v)
		}
	}
	return env
}

// runBounded runs name from /, as the node's user, with probeEnv and stdin, and returns stdout.
// Each stream is cut at probeOutputLimit; more stdout than that is an error. A failure carries
// the last line of stderr, cut short.
func runBounded(ctx context.Context, name string, args []string, stdin string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Dir = "/"
	cmd.Env = probeEnv()
	cmd.Stdin = strings.NewReader(stdin)
	stdout := &capped{limit: probeOutputLimit}
	stderr := &capped{limit: probeOutputLimit}
	cmd.Stdout, cmd.Stderr = stdout, stderr
	cmd.WaitDelay = time.Second
	if err := cmd.Run(); err != nil {
		if last := lastLine(stderr.buf.String()); last != "" {
			return nil, fmt.Errorf("%w: %s", err, last)
		}
		return nil, err
	}
	if stdout.over {
		return nil, fmt.Errorf("more than %d bytes of output", probeOutputLimit)
	}
	return stdout.buf.Bytes(), nil
}

func lastLine(s string) string {
	lines := strings.Split(strings.TrimSpace(s), "\n")
	last := strings.TrimSpace(lines[len(lines)-1])
	if len(last) > 200 {
		last = last[:200] + "..."
	}
	return last
}

// capped keeps the first limit bytes written to it and drops the rest, never failing the writer.
type capped struct {
	buf   bytes.Buffer
	limit int
	over  bool
}

func (c *capped) Write(p []byte) (int, error) {
	if room := c.limit - c.buf.Len(); room < len(p) {
		c.over = true
		if room > 0 {
			c.buf.Write(p[:room])
		}
		return len(p), nil
	}
	return c.buf.Write(p)
}

var (
	credentialName = regexp.MustCompile(`^[A-Z][A-Z0-9_]*_(API_KEY|TOKEN)$`)
	envLine        = regexp.MustCompile(`^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$`)
)

// notModelCredentials are credential-shaped names the node or a gateway sets that do not reach a
// model provider.
var notModelCredentials = map[string]bool{"MATRIX_ACCESS_TOKEN": true}

// ModelCredentialNames lists, by name only, the model credentials the profile at profileDir
// carries: non-empty `*_API_KEY` or `*_TOKEN` lines in its .env, and the provider entries of its
// auth.json. Values are read only to tell empty from set and are never returned.
func ModelCredentialNames(profileDir string) []string {
	var names []string
	if data, err := os.ReadFile(filepath.Join(profileDir, ".env")); err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			m := envLine.FindStringSubmatch(line)
			if m == nil || !credentialName.MatchString(m[1]) || notModelCredentials[m[1]] {
				continue
			}
			if v := strings.Trim(strings.TrimSpace(m[2]), `"'`); v != "" {
				names = append(names, ".env "+m[1])
			}
		}
	}
	if data, err := os.ReadFile(filepath.Join(profileDir, "auth.json")); err == nil {
		var doc map[string]any
		if json.Unmarshal(data, &doc) == nil {
			for _, key := range []string{"providers", "credential_pool"} {
				if section, ok := doc[key].(map[string]any); ok {
					for provider, entry := range section {
						if hasSetValue(entry) {
							names = append(names, "auth.json "+provider)
						}
					}
				}
			}
		}
	}
	sort.Strings(names)
	return names
}

// hasSetValue reports whether v holds any non-empty string anywhere inside it.
func hasSetValue(v any) bool {
	switch t := v.(type) {
	case string:
		return strings.TrimSpace(t) != ""
	case map[string]any:
		for _, x := range t {
			if hasSetValue(x) {
				return true
			}
		}
	case []any:
		for _, x := range t {
			if hasSetValue(x) {
				return true
			}
		}
	}
	return false
}

// Preflight runs attach's own checks against the station's profile and adds what the turn after
// attach needs. It writes nothing.
func (m Manager) Preflight(ctx context.Context, stationID, stationKey string) ([]PreflightCheck, error) {
	profileDir, err := m.Profile(stationKey)
	if err != nil {
		return nil, &Refusal{Code: CodeInvalid, Message: fmt.Sprintf("no profile for %s: %v", stationKey, err)}
	}
	var checks []PreflightCheck
	add := func(c PreflightCheck) { checks = append(checks, c) }

	inspection, err := m.Terminal.Inspect(profileDir)
	if err != nil {
		add(PreflightCheck{Check: CheckTerminal, Detail: err.Error(), Next: "Repair the profile's config.yaml."})
	} else {
		b := inspection.Backend
		attached := false
		if attempt, _, ok := m.Status(stationID); ok && attempt != "" {
			attached = true
		}
		free := b == "" || b == "local" || (b == "ssh" && attached)
		detail := "local"
		if b != "" {
			detail = b
		}
		if attached {
			detail += " (attached to a bench now)"
		}
		add(PreflightCheck{Check: CheckTerminal, OK: free, Detail: detail,
			Next: "Set terminal.backend back to local in the profile's config.yaml; attach refuses any other backend it did not write."})
		mounts := strings.Join(inspection.CredentialMounts, "; ")
		add(PreflightCheck{Check: CheckMountedFiles, OK: len(inspection.CredentialMounts) == 0,
			Detail: map[bool]string{true: "none", false: mounts}[len(inspection.CredentialMounts) == 0],
			Next:   "Remove terminal.credential_files, and move each skill that declares required_credential_files out of the profile's skills (for example to skills-held/); Hermes would copy those files into the bench."})
	}

	add(m.socketCheck(profileDir))

	if err := m.pluginReady(profileDir); err != nil {
		add(PreflightCheck{Check: CheckPlugin, Detail: err.Error(), Next: "apn hermes-live enable (with --profile for a named profile), then restart the gateway."})
	} else {
		add(PreflightCheck{Check: CheckPlugin, OK: true, Detail: "installed and enabled"})
	}

	rt, err := m.hermesRuntime(ctx)
	python := rt.Python
	if err != nil {
		add(PreflightCheck{Check: CheckExtras, Detail: err.Error(), Next: "Install Hermes for the node's user so `hermes` resolves on its PATH."})
	} else if missing, err := m.missingModules(ctx, rt); err != nil {
		add(PreflightCheck{Check: CheckExtras, Detail: err.Error(), Next: "Check that Hermes's Python runs for the node's user."})
	} else if len(missing) > 0 && rt.Bootstrap != "" {
		add(PreflightCheck{Check: CheckExtras, Detail: python + " cannot import " + strings.Join(missing, ", ") + "; " + rt.How,
			Next: "Hermes selects its own dependency environment at each start: add its acp and mcp extras through Hermes (its installer, or hermes update with those extras), at the versions Hermes pins."})
	} else if len(missing) > 0 {
		add(PreflightCheck{Check: CheckExtras, Detail: python + " cannot import " + strings.Join(missing, ", "),
			Next: "Install Hermes's acp and mcp extras into that environment (for example uv pip install --python " + python + " agent-client-protocol mcp), at the versions Hermes pins."})
	} else {
		add(PreflightCheck{Check: CheckExtras, OK: true, Detail: python + " imports " + strings.Join(requiredModules, ", ") + "; " + rt.How})
	}

	if names := m.modelCredentials(profileDir); len(names) > 0 {
		add(PreflightCheck{Check: CheckModelKey, OK: true, Detail: strings.Join(names, ", ")})
	} else {
		add(PreflightCheck{Check: CheckModelKey, Warn: true,
			Detail: "no *_API_KEY or *_TOKEN in the profile's .env and no provider in its auth.json; a bench turn uses the station's own model credential",
			Next:   "Give the profile a model credential (hermes auth, or the provider's key in its .env). Ignore this if the provider authenticates another way."})
	}
	return checks, nil
}

// socketCheck says whether the SSH socket Hermes binds for a bench fits the sun_path limit, as
// ACPScope will launch the session: as it is, under a short temp dir, or not at all.
func (m Manager) socketCheck(profileDir string) PreflightCheck {
	p := m.planSocket(profileDir)
	switch {
	case !p.Short:
		return PreflightCheck{Check: CheckSSHSocket, OK: true,
			Detail: fmt.Sprintf("%d bytes under %s (at most %d)", p.Len, p.TempRoot, SocketPathBudget)}
	case p.Err == nil:
		return PreflightCheck{Check: CheckSSHSocket, OK: true,
			Detail: fmt.Sprintf("short temp dir will be used: %d bytes under %s is over %d, so a bench session gets a temp dir under %s (%d bytes)",
				p.Len, p.TempRoot, SocketPathBudget, filepath.Join(p.Home, ShortTempDir), p.ShortLen)}
	default:
		return PreflightCheck{Check: CheckSSHSocket,
			Detail: fmt.Sprintf("%d bytes under %s is over %d, and %v", p.Len, p.TempRoot, SocketPathBudget, p.Err),
			Next: fmt.Sprintf("Run the node as a user whose home is at most %d characters, or set TMPDIR in the node's environment to a directory of its user's of at most %d characters.",
				SocketPathBudget-hermesSocketTail-len("/"+ShortTempDir+"/")-shortTempIDLen, SocketPathBudget-hermesSocketTail)}
	}
}

func (m Manager) hermesRuntime(ctx context.Context) (HermesRuntime, error) {
	if m.HermesRuntime != nil {
		return m.HermesRuntime(ctx)
	}
	return FindHermesRuntime(ctx)
}

func (m Manager) missingModules(ctx context.Context, rt HermesRuntime) ([]string, error) {
	if m.MissingModules != nil {
		return m.MissingModules(ctx, rt, requiredModules)
	}
	return MissingModules(ctx, rt, requiredModules)
}

func (m Manager) modelCredentials(profileDir string) []string {
	if m.ModelCredentials != nil {
		return m.ModelCredentials(profileDir)
	}
	return ModelCredentialNames(profileDir)
}
