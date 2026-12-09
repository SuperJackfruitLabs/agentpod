package benchbridge

import (
	"context"
	"errors"
	"reflect"
	"time"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchcoordinatorwire"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchremote"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchworkspace"
)

// remote serves attach, finish and discard, the remote launch's operations.
// Only a remote-v1 profile answers them; any other launch refuses unsupported.
// Each first asks the hub (current phase "attach", "finish" or "discard")
// whether this exact request for this exact binding is current, then drives
// the attempt's own journal record.
func (h *Handler) remote(ctx context.Context, r benchcoordinatorwire.Request, raw []byte, p LocalProfile, intent Intent) (benchcoordinatorwire.Response, error) {
	if p.Launch != benchremote.Mode {
		response := refused(r.Operation)
		response.Code = "unsupported"
		return response, nil
	}
	if intent.Spec == nil || intent.Launch != benchremote.Mode {
		return pending(r), ErrIntent
	}
	prospective := intent
	prospective.ExecuteRequest, prospective.ExecuteSHA256 = string(raw), rawSHA(raw)
	if err := h.check(ctx, r, p, prospective, r.Operation); errors.Is(err, ErrStale) {
		return staleOwner(r), nil
	} else if err != nil {
		return refused(r.Operation), ErrCurrent
	}
	m, ok := h.manager(r, p, prospective, r.Operation).(benchremote.Coordinator)
	if !ok {
		return refused(r.Operation), ErrRegistry
	}
	saved, err := m.Reserved(ctx, *intent.Spec)
	if err != nil || !reflect.DeepEqual(saved, *intent.Spec) {
		return pending(r), ErrIntent
	}
	if r.Operation == "attach" {
		credential, err := m.Attach(ctx, saved, r.BindingSHA256, r.PublicKey)
		if err != nil {
			return failed(r, err)
		}
		return attachedResponse(r, credential)
	}
	if r.Operation == "discard" {
		d, err := m.Discard(ctx, saved, r.BindingSHA256)
		if err != nil {
			return failed(r, err)
		}
		return discardedResponse(r, d)
	}
	completion, err := m.Finish(ctx, saved, r.BindingSHA256, benchremote.Report{Handoff: r.Report.Handoff, Outcome: r.Report.Outcome})
	if err != nil {
		return failed(r, err)
	}
	return completedResponse(r, saved, completion)
}

// discardedResponse says what the discard removed and kept: its id and, per
// member, the count and first paths. The directory it kept them in stays here.
func discardedResponse(r benchcoordinatorwire.Request, d benchremote.Discarded) (benchcoordinatorwire.Response, error) {
	response := pending(r)
	response.State = "discarded"
	response.Discard = &benchcoordinatorwire.Discard{ID: d.ID, Members: make([]benchcoordinatorwire.DiscardMember, 0, len(d.Members))}
	for _, m := range d.Members {
		response.Discard.Members = append(response.Discard.Members, benchcoordinatorwire.DiscardMember{Name: m.Name, Paths: m.Paths,
			FirstPaths: append([]string{}, m.FirstPaths...), Committed: m.Committed})
	}
	return checkedResponse(r, response)
}

// attachedResponse carries the certificate and what the agent's SSH client
// needs. benchd's reply never held the lease token, and nothing here adds it.
func attachedResponse(r benchcoordinatorwire.Request, c benchworkspace.RemoteCredential) (benchcoordinatorwire.Response, error) {
	response := pending(r)
	response.State = "attached"
	response.Credential = &benchcoordinatorwire.RemoteCredential{Certificate: c.Certificate, User: c.User, Address: c.Address, HostKey: c.HostKey,
		HostKeyFingerprint: c.HostKeyFingerprint, LeaseID: c.LeaseID, Generation: c.Generation, ValidBefore: c.ValidBefore.UTC().Format(time.RFC3339Nano),
		WorkingDirectory: c.WorkingDirectory}
	return checkedResponse(r, response)
}
