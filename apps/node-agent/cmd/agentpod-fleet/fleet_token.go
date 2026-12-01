package main

// `fleet token --audience URL` prints a short-lived access token for a service other than the
// hub, exchanged with the device credential `fleet login` stored. It exists to be piped.
//
// It never stores what it fetches: token.json and the stored audience stay as `fleet login`
// left them, so a token for one host cannot replace the hub token the other verbs use.

import (
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"strings"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/fleetcred"
)

const pipeOnlyNotice = "fleet token prints a bearer token: pipe it, for example fleet token --audience URL | bench workspace remote-credential … --id-token-file -"

// stdoutIsTerminal reports whether stdout is a character device (a terminal).
func stdoutIsTerminal() bool {
	fi, err := os.Stdout.Stat()
	return err == nil && fi.Mode()&os.ModeCharDevice != 0
}

// fleetToken runs the verb and returns the exit code. Streams and the terminal check are
// injected so tests need neither a real terminal nor a process exit.
func fleetToken(args []string, stdout, stderr io.Writer, isTerminal func() bool) int {
	fs := flag.NewFlagSet("token", flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.Usage = func() { fmt.Fprintln(stderr, "usage: fleet token --audience URL") }
	audience := fs.String("audience", "", "the https URL of the service the token is for")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	u, err := url.Parse(strings.TrimSpace(*audience))
	if *audience == "" || err != nil || u.Scheme != "https" || u.Host == "" {
		fmt.Fprintln(stderr, "fleet token: --audience must be an absolute https:// URL")
		return 2
	}
	if isTerminal() {
		fmt.Fprintln(stderr, pipeOnlyNotice)
		return 1
	}
	d, err := fleetcred.LoadDevice()
	if err != nil {
		fmt.Fprint(stderr, notSignedInMessage())
		return 1
	}
	if d.PlaneURL == "" {
		fmt.Fprintln(stderr, "fleet token needs a device credential from an account service; run fleet login again")
		return 1
	}
	token, err := fleetcred.ExchangeAtPlaneFor(d, strings.TrimSpace(*audience))
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	fmt.Fprintln(stdout, token)
	return 0
}
