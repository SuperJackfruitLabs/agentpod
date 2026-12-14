// Package forgesync runs `fleet forge sync`: it asks the hub for the forge fence's plan and prints
// it, or applies the plan whose hash the operator confirmed. The command's flags stay in
// cmd/agentpod-fleet, where the reference table reads them.
package forgesync

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"time"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/fleetcli"
)

const path = "/api/forge/sync"

var hashRE = regexp.MustCompile(`^[0-9a-f]{64}$`)

// Hub is how the command reaches the hub: its base URL, and the operator's token (resolved only
// when a request is about to be sent).
type Hub struct {
	Base  func() string
	Token func() string
}

// Run checks (apply false) or applies (apply true, with the hash a check printed). It exits the
// process on any refusal, as the other fleet verbs do.
func Run(h Hub, apply bool, confirm string, asJSON bool) {
	if apply != (confirm != "") {
		fleetcli.Refuse("--apply and --confirm HASH go together: check first, then apply the hash the check printed")
	}
	if apply && !hashRE.MatchString(confirm) {
		fleetcli.Refuse("--confirm must be the 64-character hash a check printed")
	}

	if !apply {
		body := request(h, http.MethodGet, nil, 120*time.Second, asJSON)
		if asJSON {
			fmt.Println(string(bytes.TrimSpace(body)))
			return
		}
		var resp struct {
			Plan fleetcli.ForgeSyncPlan `json:"plan"`
			Hash string                 `json:"hash"`
		}
		if err := json.Unmarshal(body, &resp); err != nil {
			fmt.Fprintln(os.Stderr, "the hub's reply was not readable")
			os.Exit(1)
		}
		fleetcli.PrintForgeSyncPlan(os.Stdout, resp.Plan, resp.Hash)
		return
	}

	payload, _ := json.Marshal(map[string]string{"confirm": confirm})
	body := request(h, http.MethodPost, bytes.NewReader(payload), 300*time.Second, asJSON)
	if asJSON {
		fmt.Println(string(bytes.TrimSpace(body)))
		return
	}
	var resp struct {
		Applied []string `json:"applied"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		fmt.Fprintln(os.Stderr, "the hub's reply was not readable")
		os.Exit(1)
	}
	printApplied(os.Stdout, resp.Applied)
}

// request sends one authenticated request. A refusal exits 1: as text on stderr, or with --json as
// the hub's JSON body on stdout (a non-JSON body is wrapped), so a script reads one shape.
func request(h Hub, method string, body io.Reader, timeout time.Duration, asJSON bool) []byte {
	token := h.Token()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, h.Base()+path, body)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		fmt.Fprintf(os.Stderr, "could not reach %s: %v\n", h.Base(), err)
		os.Exit(1)
	}
	defer res.Body.Close()
	out, _ := io.ReadAll(res.Body)
	if res.StatusCode < 400 {
		return out
	}
	if !asJSON {
		fmt.Fprintf(os.Stderr, "hub returned %d: %s\n", res.StatusCode, bytes.TrimSpace(out))
		os.Exit(1)
	}
	if json.Valid(out) {
		fmt.Println(string(bytes.TrimSpace(out)))
	} else {
		wrapped, _ := json.Marshal(map[string]any{"error": "hub-error", "status": res.StatusCode, "message": string(bytes.TrimSpace(out))})
		fmt.Println(string(wrapped))
	}
	os.Exit(1)
	return nil
}

func printApplied(w io.Writer, applied []string) {
	if len(applied) == 0 {
		fmt.Fprintln(w, "Nothing to apply: the forge already matches.")
		return
	}
	fmt.Fprintf(w, "Applied %d change(s):\n", len(applied))
	for _, a := range applied {
		fmt.Fprintf(w, "  %s\n", a)
	}
}
