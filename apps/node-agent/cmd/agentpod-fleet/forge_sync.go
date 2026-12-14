package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"time"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/fleetcli"
)

const forgeSyncPath = "/api/forge/sync"

var forgeSyncHashRE = regexp.MustCompile(`^[0-9a-f]{64}$`)

// fleetForge is `fleet forge <verb>`. Today the only verb is `sync`.
func fleetForge(args []string) {
	if len(args) == 0 || helpRequested(args) {
		fmt.Println(fleetcli.ForgeUsage)
		if len(args) == 0 {
			os.Exit(2)
		}
		return
	}
	switch args[0] {
	case "sync":
		fleetForgeSync(args[1:])
	default:
		fmt.Fprintln(os.Stderr, fleetcli.ForgeUsage)
		os.Exit(2)
	}
}

// fleetForgeSync checks, or with --apply --confirm HASH applies, the forge fence the hub plans
// from the organization plane's access grants. A check never writes; an apply is refused by the hub
// unless HASH is the hash of the plan it computes now, so nothing slips in between the two.
func fleetForgeSync(args []string) {
	fs := flag.NewFlagSet("fleet forge sync", flag.ExitOnError)
	apply := fs.Bool("apply", false, "apply the plan whose hash --confirm names")
	confirm := fs.String("confirm", "", "the plan hash a check printed")
	asJSON := fs.Bool("json", false, "print the hub's reply as JSON")
	_ = fs.Parse(args) // the FlagSet reports a bad flag itself
	if fs.NArg() != 0 {
		fleetcli.Refuse("unexpected argument %q", fs.Arg(0))
	}
	if *apply != (*confirm != "") {
		fleetcli.Refuse("--apply and --confirm HASH go together: check first, then apply the hash the check printed")
	}
	if *apply && !forgeSyncHashRE.MatchString(*confirm) {
		fleetcli.Refuse("--confirm must be the 64-character hash a check printed")
	}

	if !*apply {
		body := forgeSyncRequest(http.MethodGet, nil, 120*time.Second, *asJSON)
		if *asJSON {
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

	payload, _ := json.Marshal(map[string]string{"confirm": *confirm})
	body := forgeSyncRequest(http.MethodPost, bytes.NewReader(payload), 300*time.Second, *asJSON)
	if *asJSON {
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
	printForgeSyncApplied(os.Stdout, resp.Applied)
}

// forgeSyncRequest sends one authenticated request. A refusal exits 1: as text on stderr, or with
// --json as the hub's JSON body on stdout (a non-JSON body is wrapped), so a script reads one shape.
func forgeSyncRequest(method string, body io.Reader, timeout time.Duration, asJSON bool) []byte {
	c := requireCredential()
	req, err := http.NewRequest(method, hubBase()+forgeSyncPath, body)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	req.Header.Set("Authorization", "Bearer "+c.Token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := (&http.Client{Timeout: timeout}).Do(req)
	if err != nil {
		fmt.Fprintf(os.Stderr, "could not reach %s: %v\n", hubBase(), err)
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

func printForgeSyncApplied(w io.Writer, applied []string) {
	if len(applied) == 0 {
		fmt.Fprintln(w, "Nothing to apply: the forge already matches.")
		return
	}
	fmt.Fprintf(w, "Applied %d change(s):\n", len(applied))
	for _, a := range applied {
		fmt.Fprintf(w, "  %s\n", a)
	}
}
