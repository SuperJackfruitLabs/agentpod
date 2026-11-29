package benchattach

// `bench.remote.preflight`: what attach and the turn after it need from the station's Hermes,
// checked ahead of the first card. It reads and changes nothing a live attachment uses, so
// `fleet bench doctor` may ask it at any time. Every check names what to fix; no check reports a
// secret's value, only the names of the variables or files it found.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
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
	CheckTerminal        = "terminal backend"
	CheckCredentialFiles = "credential files"
	CheckPlugin          = "agentpod-live plugin"
	CheckExtras          = "Hermes ACP and MCP extras"
	CheckModelKey        = "model credential"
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

const pythonProbeTimeout = 30 * time.Second

// HermesPython is the interpreter the station's `hermes` runs under: the script's shebang, as
// the node resolves `hermes` for ACP. Empty with an error when it cannot be found.
func HermesPython() (string, error) {
	bin, err := exec.LookPath("hermes")
	if err != nil {
		return "", fmt.Errorf("hermes is not on this node's PATH")
	}
	real, err := filepath.EvalSymlinks(bin)
	if err != nil {
		return "", fmt.Errorf("resolving %s: %v", bin, err)
	}
	f, err := os.Open(real)
	if err != nil {
		return "", fmt.Errorf("reading %s: %v", real, err)
	}
	defer f.Close()
	line, _ := bufio.NewReader(f).ReadString('\n')
	if !strings.HasPrefix(line, "#!") {
		return "", fmt.Errorf("%s is not a Python script with a shebang", real)
	}
	fields := strings.Fields(strings.TrimPrefix(line, "#!"))
	if len(fields) == 0 {
		return "", fmt.Errorf("%s has an empty shebang", real)
	}
	if filepath.Base(fields[0]) == "env" && len(fields) > 1 {
		return exec.LookPath(fields[1])
	}
	return fields[0], nil
}

// MissingModules imports each module in python and returns the ones that fail. The script is
// fixed; nothing from the request reaches the command line.
func MissingModules(ctx context.Context, python string, modules []string) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, pythonProbeTimeout)
	defer cancel()
	script := "import importlib,sys\nfor m in sys.argv[1:]:\n    try:\n        importlib.import_module(m)\n    except Exception:\n        print(m)\n"
	cmd := exec.CommandContext(ctx, python, append([]string{"-I", "-c", script}, modules...)...)
	var out bytes.Buffer
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("running %s: %v", python, err)
	}
	return strings.Fields(out.String()), nil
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
		add(PreflightCheck{Check: CheckCredentialFiles, OK: len(inspection.CredentialMounts) == 0,
			Detail: map[bool]string{true: "none", false: mounts}[len(inspection.CredentialMounts) == 0],
			Next:   "Remove terminal.credential_files, and move each skill that declares required_credential_files out of the profile's skills (for example to skills-held/); Hermes would copy those files into the bench."})
	}

	if err := m.pluginReady(profileDir); err != nil {
		add(PreflightCheck{Check: CheckPlugin, Detail: err.Error(), Next: "apn hermes-live enable (with --profile for a named profile), then restart the gateway."})
	} else {
		add(PreflightCheck{Check: CheckPlugin, OK: true, Detail: "installed and enabled"})
	}

	python, err := m.hermesPython()
	if err != nil {
		add(PreflightCheck{Check: CheckExtras, Detail: err.Error(), Next: "Install Hermes for the node's user so `hermes` resolves on its PATH."})
	} else if missing, err := m.missingModules(ctx, python); err != nil {
		add(PreflightCheck{Check: CheckExtras, Detail: err.Error(), Next: "Check that Hermes's Python runs for the node's user."})
	} else if len(missing) > 0 {
		add(PreflightCheck{Check: CheckExtras, Detail: python + " cannot import " + strings.Join(missing, ", "),
			Next: "Install Hermes's acp and mcp extras into that environment (for example uv pip install --python " + python + " agent-client-protocol mcp), at the versions Hermes pins."})
	} else {
		add(PreflightCheck{Check: CheckExtras, OK: true, Detail: python + " imports " + strings.Join(requiredModules, ", ")})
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

func (m Manager) hermesPython() (string, error) {
	if m.HermesPython != nil {
		return m.HermesPython()
	}
	return HermesPython()
}

func (m Manager) missingModules(ctx context.Context, python string) ([]string, error) {
	if m.MissingModules != nil {
		return m.MissingModules(ctx, python, requiredModules)
	}
	return MissingModules(ctx, python, requiredModules)
}

func (m Manager) modelCredentials(profileDir string) []string {
	if m.ModelCredentials != nil {
		return m.ModelCredentials(profileDir)
	}
	return ModelCredentialNames(profileDir)
}
