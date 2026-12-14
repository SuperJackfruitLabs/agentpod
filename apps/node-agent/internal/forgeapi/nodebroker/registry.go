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
// runs its stk (for example `sudo -n -u stk env STK_HOME=/var/lib/stk /usr/local/bin/stk`).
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

// Load returns the registration; ok is false when nothing is registered. A file that is not
// private (0600) or not owned by root or this process's user is refused: the command prefix in it
// is run as the node, so a file others can write would be a way in.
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
	if st.Mode().Perm()&0o077 != 0 {
		return Registration{}, false, fmt.Errorf("%s must be private (mode 0600), is %04o", p, st.Mode().Perm())
	}
	if err := checkOwner(st); err != nil {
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

// Save writes the registration atomically with mode 0600.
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
	if err := tmp.Chmod(0o600); err != nil {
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
