package stkclient

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
)

// BrokerClient is the part of stk a node needs to keep one agent's slot in the node's single
// broker. The broker is reached through a command prefix the operator registered (typically
// `sudo -n -u <broker user> /usr/local/sbin/stk-node-broker`, a fixed wrapper), not through a
// binary path.
type BrokerClient interface {
	HandoverKey(ctx context.Context) (string, error)
	// HandoverOpenFor stores the sealed envelope in the principal's own slot for service. The
	// envelope goes to stdin only.
	HandoverOpenFor(ctx context.Context, service, principal, envelope string) error
	// ForgetFor withdraws the principal's slot for service (`stk forget`).
	ForgetFor(ctx context.Context, service, principal string) error
	// AccessLoaded reports whether `stk doctor` shows the broker's access grants loaded.
	AccessLoaded(ctx context.Context) (bool, error)
}

var principalRE = regexp.MustCompile(`^prn_[0-9a-f]{20}$`)

// ValidPrincipal reports whether s is an organization-plane principal id.
func ValidPrincipal(s string) bool { return principalRE.MatchString(s) }

// NewCommand returns a client that runs argv (a command prefix, split as an argv list, never
// through a shell) followed by the stk subcommand.
func NewCommand(argv []string, opts Options) (BrokerClient, error) {
	if len(argv) == 0 || strings.TrimSpace(argv[0]) == "" {
		return nil, errors.New("stk command is empty")
	}
	for _, a := range argv {
		if strings.ContainsRune(a, 0) {
			return nil, errors.New("stk command has a NUL byte")
		}
	}
	c := New(argv[0], opts).(*client)
	c.prefix = append([]string(nil), argv[1:]...)
	return c, nil
}

func checkPrincipal(sub, principal string) error {
	if !ValidPrincipal(principal) {
		return errors.New("stk " + sub + ": invalid principal")
	}
	return nil
}

func (c *client) HandoverOpenFor(ctx context.Context, service, principal, envelope string) error {
	if err := checkService("handover open", service); err != nil {
		return err
	}
	if err := checkPrincipal("handover open", principal); err != nil {
		return err
	}
	if strings.TrimSpace(envelope) == "" {
		return errors.New("stk handover open: empty envelope")
	}
	out, err := c.call(ctx, "handover open", []string{"handover", "open", service, "--principal", principal, "--json"}, []byte(envelope))
	if err != nil {
		return err
	}
	var d struct {
		Stored *bool `json:"stored"`
	}
	if json.Unmarshal(out, &d) != nil || d.Stored == nil || !*d.Stored {
		return badOutput("handover open", 0, "")
	}
	return nil
}

func (c *client) ForgetFor(ctx context.Context, service, principal string) error {
	if err := checkService("forget", service); err != nil {
		return err
	}
	if err := checkPrincipal("forget", principal); err != nil {
		return err
	}
	_, err := c.call(ctx, "forget", []string{"forget", service, "--principal", principal}, nil)
	return err
}

// AccessLoaded: stk doctor prints one `access:` line, healthy as "access: policy version N,
// refreshed ...". No such line, or one that is not ok, means not loaded. Doctor exits non-zero
// when any check fails (credentials, leak check, live probe), so its report is read whatever the
// exit: only the access line decides. Output that is not a doctor report is still an error.
func (c *client) AccessLoaded(ctx context.Context) (bool, error) {
	rep, err := c.doctorAnyExit(ctx)
	if err != nil {
		return false, err
	}
	for _, ch := range rep.Checks {
		if ch.OK && !ch.Warn && (strings.HasPrefix(ch.Detail, "access: policy version") || strings.HasPrefix(ch.Name, "access: policy version")) {
			return true, nil
		}
	}
	return false, nil
}
