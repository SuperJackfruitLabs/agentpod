package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"strings"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/forgeapi/nodebroker"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/stkclient"
)

// nodeBrokerRegistryEnv overrides where the node broker registration lives.
const nodeBrokerRegistryEnv = "AGENTPOD_NODE_BROKER_REGISTRY"

func nodeBrokerRegistry(path string, getenv func(string) string) nodebroker.Registry {
	if path == "" {
		path = getenv(nodeBrokerRegistryEnv)
	}
	return nodebroker.Registry{Path: path}
}

// newNodeBrokerService is what run.go hands to the forge.api handler for `target: "node-broker"`
// frames. It reads the registration on every frame, so `apn forge-api node-broker register` takes
// effect without a restart.
func newNodeBrokerService(getenv func(string) string) *nodebroker.Service {
	return &nodebroker.Service{
		Registry: nodeBrokerRegistry("", getenv),
		NewClient: func(argv []string) (stkclient.BrokerClient, error) {
			return stkclient.NewCommand(argv, stkclient.Options{})
		},
	}
}

// forgeAPINodeBroker is `apn forge-api node-broker register|show|unregister`.
func forgeAPINodeBroker(args []string, out, errw io.Writer, getenv func(string) string) int {
	if len(args) == 0 {
		fmt.Fprintln(errw, "forge-api node-broker: want register, show or unregister")
		return 2
	}
	verb := args[0]
	fs := flag.NewFlagSet("forge-api node-broker "+verb, flag.ContinueOnError)
	fs.SetOutput(errw)
	cfgPath := fs.String("config", "", "registration file (default "+nodebroker.DefaultRegistryPath+", or $"+nodeBrokerRegistryEnv+")")
	service := fs.String("service", "", "the node broker's service name (register)")
	stkCmd := fs.String("stk-command", "", "command prefix that runs the broker's stk, split on spaces and never run by a shell (register)")
	switch verb {
	case "register", "show", "unregister":
	default:
		fmt.Fprintf(errw, "forge-api node-broker: unknown verb %q (try: register, show, unregister)\n", verb)
		return 2
	}
	if err := fs.Parse(args[1:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}
	reg := nodeBrokerRegistry(*cfgPath, getenv)
	switch verb {
	case "register":
		argv, err := nodebroker.SplitCommand(*stkCmd)
		if err != nil {
			fmt.Fprintf(errw, "forge-api node-broker register: --stk-command: %v\n", err)
			return 2
		}
		if *service == "" {
			fmt.Fprintln(errw, "forge-api node-broker register: --service is required")
			return 2
		}
		if err := reg.Save(nodebroker.Registration{Service: *service, StkCommand: argv}); err != nil {
			fmt.Fprintf(errw, "forge-api node-broker register: %v\n", err)
			return 1
		}
		fmt.Fprintf(out, "registered node broker: service %s, stk command: %s\n", *service, strings.Join(argv, " "))
	case "show":
		r, ok, err := reg.Load()
		if err != nil {
			fmt.Fprintf(errw, "forge-api node-broker show: %v\n", err)
			return 1
		}
		if !ok {
			fmt.Fprintln(out, "no node broker registered")
			return 0
		}
		fmt.Fprintf(out, "service:     %s\nstk command: %s\n", r.Service, strings.Join(r.StkCommand, " "))
	case "unregister":
		if err := reg.Remove(); err != nil {
			fmt.Fprintf(errw, "forge-api node-broker unregister: %v\n", err)
			return 1
		}
		fmt.Fprintln(out, "node broker unregistered")
	}
	return 0
}
