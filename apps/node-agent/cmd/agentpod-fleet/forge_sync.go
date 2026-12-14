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
		body := fleetRequestBytes(http.MethodGet, forgeSyncPath, nil, "", 120*time.Second)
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
	body := fleetRequestBytes(http.MethodPost, forgeSyncPath, bytes.NewReader(payload), "application/json", 300*time.Second)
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
