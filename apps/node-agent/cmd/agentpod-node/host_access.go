package main

import (
	"log"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/config"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/descriptor"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/gateway"
)

// hostAccessFor is what this node's owner lets the hub do on the host: the config's `terminal`
// and `fileWrites`, or the default for a node running as root (off) or not (on). What is off is
// also withheld from every station's advertised capabilities, so the hub refuses the call and
// the console does not offer it.
func hostAccessFor(cfg config.Config, asRoot bool, reg *descriptor.Registry) gateway.HostAccess {
	access := gateway.HostAccess{Terminal: cfg.TerminalAllowed(asRoot), FileWrites: cfg.FileWritesAllowed(asRoot)}
	if !access.Terminal {
		reg.WithholdCapability("terminal")
		log.Printf(`terminal: off (set "terminal": true in the node config to allow the hub a shell on this host)`)
	}
	if !access.FileWrites {
		reg.WithholdCapability("fs.write")
		log.Printf(`file writes: off (set "fileWrites": true in the node config to allow the hub to change station files)`)
	}
	return access
}
