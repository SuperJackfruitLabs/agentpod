package benchbridge

import (
	"context"
	"encoding/json"
	"slices"
	"sync"
	"time"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchworkspace"
)

// featuresTTL is how long a remote_status answer stands before the node asks again.
const featuresTTL = 10 * time.Minute

// features caches what benchd's remote_status says the host supports. Only an answer is cached
// (an empty list included, for a benchd with remote access off or one that predates features);
// an error never is, so the next create asks again. Unknown feature names are kept and ignored.
type features struct {
	mu   sync.Mutex
	at   time.Time
	list []string
	held bool
}

// read returns the cached list while it is younger than featuresTTL, unless fresh; otherwise it
// asks benchd once.
func (f *features) read(ctx context.Context, c *benchworkspace.Client, now time.Time, fresh bool) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !fresh && f.held && !now.Before(f.at) && now.Sub(f.at) < featuresTTL {
		return f.list, nil
	}
	list, err := c.RemoteFeatures(ctx)
	if err != nil {
		return nil, err
	}
	f.list, f.at, f.held = list, now, true
	return list, nil
}

func (h *Handler) clock() time.Time {
	if h.now != nil {
		return h.now()
	}
	return time.Now()
}

// labelsSupported says benchd takes labels on create and recover. Any failure to tell is "no":
// the bench is created exactly as before, only without the labels watching needs.
func (h *Handler) labelsSupported(ctx context.Context) bool {
	list, err := h.features.read(ctx, h.client, h.clock(), false)
	return err == nil && slices.Contains(list, "labels")
}

// principalSupported says benchd takes agent_principal on create, recover, lease, run and setup.
// Any failure to tell is "no": the requests go out exactly as before, naming no agent.
func (h *Handler) principalSupported(ctx context.Context) bool {
	list, err := h.features.read(ctx, h.client, h.clock(), false)
	return err == nil && slices.Contains(list, "agent_principal")
}

// cardLabels are the labels a card's bench is created with, when benchd takes them: its board and
// card. nil when benchd does not advertise labels, or when the IDs are not label values.
func (h *Handler) cardLabels(ctx context.Context, boardID, cardID string) map[string]string {
	labels := map[string]string{"board": boardID, "card": cardID}
	// The client's own label rule decides, on a minimal create it would send.
	yes := true
	probe := benchworkspace.Request{Version: benchworkspace.Version, Operation: "create", Key: "label_probe", CheckpointRepository: "a",
		Repositories: []benchworkspace.Repository{{Name: "a", Repository: "/a", Branch: "b", Base: "main"}}, Initialize: &yes, RequestID: "label_probe", Labels: labels}
	raw, err := json.Marshal(probe)
	if err != nil {
		return nil
	}
	if _, err := benchworkspace.Parse(raw); err != nil || !h.labelsSupported(ctx) {
		return nil
	}
	return labels
}
