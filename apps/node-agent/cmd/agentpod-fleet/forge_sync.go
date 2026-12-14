package main

import (
	"flag"
	"fmt"
	"os"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/fleetcli"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/forgesync"
)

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
// from the organization plane's access grants (internal/forgesync does the work).
func fleetForgeSync(args []string) {
	fs := flag.NewFlagSet("fleet forge sync", flag.ExitOnError)
	apply := fs.Bool("apply", false, "apply the plan whose hash --confirm names")
	confirm := fs.String("confirm", "", "the plan hash a check printed")
	asJSON := fs.Bool("json", false, "print the hub's reply as JSON")
	_ = fs.Parse(args) // the FlagSet reports a bad flag itself
	if fs.NArg() != 0 {
		fleetcli.Refuse("unexpected argument %q", fs.Arg(0))
	}
	forgesync.Run(forgesync.Hub{Base: hubBase, Token: func() string { return requireCredential().Token }}, *apply, *confirm, *asJSON)
}
