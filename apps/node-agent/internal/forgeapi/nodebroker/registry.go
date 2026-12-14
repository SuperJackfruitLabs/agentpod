// Package nodebroker delivers per-agent forge tokens into the node's single broker (spec §5): the
// forge.api verbs for frames with `target: "node-broker"`.
//
// The node broker is registered by the operator (`apn forge-api node-broker register`): a node-local
// file names the broker's service and the command prefix that reaches its stk. A node-broker frame
// names no station and carries a principal; the token goes hub -> sealed envelope -> that principal's
// slot in the broker, and nowhere else. The node never writes the broker's policy (the operator owns
// it) and never holds, prints or logs the envelope beyond the stdin of one `stk handover open`.
package nodebroker

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// DefaultRegistryPath is where the registration lives unless the node is told otherwise.
const DefaultRegistryPath = "/etc/agentpod/node-broker.json"

// Registration is what the operator recorded: the broker's service name and the argv prefix that
// runs its stk, for example `sudo -n -u stk /usr/local/sbin/stk-node-broker`: a fixed wrapper
// script that pins STK_HOME, STK_CONFIG, STK_PASSPHRASE_FILE and the stk binary, and the only
// command the node's sudo rule allows. An `env VAR=... stk` prefix would need a sudo rule that lets
// the node set the broker's environment.
type Registration struct {
	Service    string   `json:"service"`
	StkCommand []string `json:"stkCommand"`
}

var serviceRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

// shellMeta are refused in a command prefix: it is split as an argv list, never run by a shell, so
// a metacharacter is a mistake the operator should hear about rather than have taken literally.
const shellMeta = ";|&$`'\"\\<>(){}*?!#~\n\r\t"

// SplitCommand splits a command prefix on whitespace. It refuses an empty prefix and any shell
// metacharacter.
func SplitCommand(s string) ([]string, error) {
	if strings.ContainsAny(s, shellMeta) {
		return nil, errors.New("the stk command is split on spaces and never run by a shell; remove quotes, pipes and other shell characters")
	}
	argv := strings.Fields(s)
	if len(argv) == 0 {
		return nil, errors.New("the stk command is empty")
	}
	return argv, nil
}

func (r Registration) validate() error {
	if !serviceRE.MatchString(r.Service) {
		return errors.New("invalid service name")
	}
	if len(r.StkCommand) == 0 || strings.TrimSpace(r.StkCommand[0]) == "" {
		return errors.New("the stk command is empty")
	}
	for _, a := range r.StkCommand {
		if a == "" || strings.ContainsAny(a, "\x00\n\r") {
			return errors.New("the stk command has an empty or malformed argument")
		}
	}
	return nil
}

// Registry is the node-local registration file.
type Registry struct{ Path string }

func (r Registry) path() string {
	if r.Path != "" {
		return r.Path
	}
	return DefaultRegistryPath
}

// Load returns the registration; ok is false when nothing is registered. The command prefix in it
// is run as the node and decides whose key the hub seals tokens to, so only a file nobody but its
// owner can write is trusted (checkFile): a root-owned file the node only reads (0644 or 0640), or
// a private file (0600) owned by the node's user. Anything else is refused.
func (r Registry) Load() (Registration, bool, error) {
	p := r.path()
	f, err := openNoFollow(p)
	if errors.Is(err, os.ErrNotExist) {
		return Registration{}, false, nil
	}
	if err != nil {
		return Registration{}, false, err
	}
	defer f.Close()
	// Everything below is read from the one open handle, so the file checked is the file read.
	st, err := f.Stat()
	if err != nil {
		return Registration{}, false, err
	}
	if !st.Mode().IsRegular() {
		return Registration{}, false, fmt.Errorf("%s is not a regular file", p)
	}
	uid, known := fileOwner(st)
	if err := checkFile(st.Mode().Perm(), uid, known, os.Geteuid()); err != nil {
		return Registration{}, false, fmt.Errorf("%s: %w", p, err)
	}
	b, err := io.ReadAll(io.LimitReader(f, 64<<10))
	if err != nil {
		return Registration{}, false, err
	}
	var reg Registration
	dec := json.NewDecoder(strings.NewReader(string(b)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&reg); err != nil {
		return Registration{}, false, fmt.Errorf("%s: unreadable registration", p)
	}
	if err := reg.validate(); err != nil {
		return Registration{}, false, fmt.Errorf("%s: %w", p, err)
	}
	return reg, true, nil
}

// checkFile decides whether a registration file may be trusted, from its mode and owner. A file
// owned by root that is not group- or other-writable is accepted (0644 or 0640): on a node that runs
// as the agents' uid, that is the only kind an agent cannot rewrite. That the node can read it is
// already proven by Load having opened it. A file owned by the node's own user must be private
// (0600). Any other owner is refused. Where the platform reports no owner, only 0600 is accepted.
func checkFile(perm os.FileMode, uid uint32, known bool, euid int) error {
	switch {
	case !known:
		if perm&0o077 != 0 {
			return fmt.Errorf("must be private (mode 0600), is %04o", perm)
		}
	case uid == 0:
		if perm&0o022 != 0 {
			return fmt.Errorf("is owned by root and must not be writable by group or others (0644 or 0640), is %04o", perm)
		}
	case euid >= 0 && int(uid) == euid:
		if perm&0o077 != 0 {
			return fmt.Errorf("is owned by the node's user and must be private (mode 0600), is %04o; or make it root-owned (0644 or 0640) so the node cannot rewrite it", perm)
		}
	default:
		return errors.New("must be owned by root (0644 or 0640) or by the node's user (0600)")
	}
	return nil
}

// Save writes the registration atomically: as root with mode 0644 (a root-owned file the node may
// read and nobody else may write), otherwise with mode 0600. It holds no secret.
func (r Registry) Save(reg Registration) error {
	if err := reg.validate(); err != nil {
		return err
	}
	p := r.path()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	b, err := json.MarshalIndent(reg, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(p), ".node-broker-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	mode := os.FileMode(0o600)
	if os.Geteuid() == 0 {
		mode = 0o644
	}
	if err := tmp.Chmod(mode); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(append(b, '\n')); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(name, p)
}

// Remove deletes the registration; none registered is success.
func (r Registry) Remove() error {
	if err := os.Remove(r.path()); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}
