package main

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchbridge"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/config"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/gateway"
)

// bench.watch and bench.unwatch are this handler's alone: with no registry, or a broken one,
// they are refused unavailable, an invalid body is refused invalid, and nothing reaches ACP.
func TestWatchVerbsAnsweredWithoutAServingRegistry(t *testing.T) {
	next := gateway.HandlerFunc(func(context.Context, string, json.RawMessage, func(int, string, bool, string) error) (any, bool, error) {
		t.Fatal("a watch verb reached generic dispatch")
		return nil, false, nil
	})
	watch := json.RawMessage(`{"tenant_id":"t","board_id":"brd_ABC123","station_id":"s","card_id":"card_ABC123","principal":"agentpod:usr_1","public_key":"ssh-ed25519 AAAA","grant_hours":8}`)
	unwatch := json.RawMessage(`{"tenant_id":"t","board_id":"brd_ABC123","station_id":"s","card_id":"card_ABC123","principal":"agentpod:usr_1"}`)
	for _, cfg := range []config.Config{{}, {ProposedCheckpointRegistry: "/missing/private/registry"}} {
		h, closeAll := checkpointCoordinatorHandler(next, cfg)
		for _, c := range []struct {
			verb   string
			params json.RawMessage
			code   string
		}{
			{benchbridge.VerbWatch, watch, "unavailable"}, {benchbridge.VerbUnwatch, unwatch, "unavailable"},
			{benchbridge.VerbWatch, unwatch, "invalid"}, {benchbridge.VerbUnwatch, watch, "invalid"},
		} {
			value, streamed, err := h.Handle(context.Background(), c.verb, c.params, nil)
			raw, _ := json.Marshal(value)
			var reply struct{ State, Code string }
			if err != nil || streamed || json.Unmarshal(raw, &reply) != nil || reply.State != "refused" || reply.Code != c.code {
				t.Fatalf("%s with %q: %s %v", c.verb, cfg.ProposedCheckpointRegistry, raw, err)
			}
		}
		closeAll()
	}
}
