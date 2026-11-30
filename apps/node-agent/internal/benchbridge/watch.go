package benchbridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
	"slices"
	"time"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchworkspace"
)

// A workspace admin watches a card's bench: the hub asks the bench host's node to grant a person's
// principal read access to the card's bench for some hours, and to have benchd sign a watcher
// certificate for the public key the person sent. The private key never exists on the node.
// Unwatching removes this principal's grants on the bench. benchd enforces everything itself (the
// grant check, the coordinator's ceiling, expiry, the read-only mount); the node only derives the
// bench from the card, exactly as a prepare does, so no caller can name another card's bench.
const (
	VerbWatch   = "bench.watch"
	VerbUnwatch = "bench.unwatch"
	// WatchCapability says a node answers bench.watch and bench.unwatch.
	WatchCapability = "bench.watch"
)

// WatchRequest names a card on one stage's selector, who watches (Principal), the public key the
// certificate is for and how long the grant lasts (1 to 24 hours).
type WatchRequest struct {
	TenantID   string `json:"tenant_id"`
	BoardID    string `json:"board_id"`
	StationID  string `json:"station_id"`
	CardID     string `json:"card_id"`
	Principal  string `json:"principal"`
	PublicKey  string `json:"public_key"`
	GrantHours int    `json:"grant_hours"`
}

// WatchCredentialWire is the certificate and what an SSH client needs to use it: public material
// only. ValidBefore is RFC 3339 UTC to the second.
type WatchCredentialWire struct {
	Certificate        string `json:"certificate"`
	User               string `json:"user"`
	Address            string `json:"address"`
	HostKey            string `json:"host_key"`
	HostKeyFingerprint string `json:"host_key_fingerprint"`
	WorkingDirectory   string `json:"working_directory"`
	ValidBefore        string `json:"valid_before"`
	GrantID            string `json:"grant_id"`
	Principal          string `json:"principal"`
}

// WatchReply is issued (with the credential and the grant's expiry) or refused with a closed Code.
type WatchReply struct {
	State          string               `json:"state"`
	Code           string               `json:"code,omitempty"`
	Credential     *WatchCredentialWire `json:"credential,omitempty"`
	GrantExpiresAt string               `json:"grant_expires_at,omitempty"`
}

// UnwatchRequest names the card's bench and the principal whose grants on it are removed.
type UnwatchRequest struct {
	TenantID  string `json:"tenant_id"`
	BoardID   string `json:"board_id"`
	StationID string `json:"station_id"`
	CardID    string `json:"card_id"`
	Principal string `json:"principal"`
}

// UnwatchReply is revoked (Removed grants), absent (there were none) or refused with a closed Code
// and the grants removed before the refusal.
type UnwatchReply struct {
	State   string `json:"state"`
	Code    string `json:"code,omitempty"`
	Removed int    `json:"removed"`
}

// watchCodes are the closed refusal codes of both verbs.
var watchCodes = map[string]bool{"unavailable": true, "unsupported": true, "invalid": true, "forbidden": true,
	"not_found": true, "conflict": true, "watchers_off": true}

func validSelector(tenantID, boardID, stationID, cardID string) bool {
	return tenantID != "" && boardID != "" && stationID != "" && cardPattern.MatchString(cardID)
}

func (r WatchRequest) valid() bool {
	return validSelector(r.TenantID, r.BoardID, r.StationID, r.CardID) && benchworkspace.ValidPrincipal(r.Principal) && benchworkspace.ValidPublicKey(r.PublicKey) &&
		r.GrantHours >= 1 && r.GrantHours <= 24
}

func (r UnwatchRequest) valid() bool {
	return validSelector(r.TenantID, r.BoardID, r.StationID, r.CardID) && benchworkspace.ValidPrincipal(r.Principal)
}

var errWatchRequest = errors.New("invalid watch request")

// exactly decodes one JSON object whose members are exactly names (no others, none missing, the
// same spelling: Go's decoder alone would match a member in another case), with no trailing data.
func exactly(raw []byte, into any, names ...string) error {
	var members map[string]json.RawMessage
	if json.Unmarshal(raw, &members) != nil || len(members) != len(names) {
		return errWatchRequest
	}
	for _, name := range names {
		if _, ok := members[name]; !ok {
			return errWatchRequest
		}
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if d.Decode(into) != nil || d.More() {
		return errWatchRequest
	}
	return nil
}

// ParseWatchRequest decodes a bench.watch body strictly and checks it; false refuses it.
func ParseWatchRequest(raw []byte) (WatchRequest, bool) {
	var r WatchRequest
	if exactly(raw, &r, "tenant_id", "board_id", "station_id", "card_id", "principal", "public_key", "grant_hours") != nil || !r.valid() {
		return WatchRequest{}, false
	}
	return r, true
}

// ParseUnwatchRequest decodes a bench.unwatch body strictly and checks it; false refuses it.
func ParseUnwatchRequest(raw []byte) (UnwatchRequest, bool) {
	var r UnwatchRequest
	if exactly(raw, &r, "tenant_id", "board_id", "station_id", "card_id", "principal") != nil || !r.valid() {
		return UnwatchRequest{}, false
	}
	return r, true
}

// watchRefusal maps a benchd failure by its code, never its status (F3): a switch that is off
// never reads as a missing bench. An M2 benchd's unknown route is unsupported.
func watchRefusal(err error) string {
	if errors.Is(err, benchworkspace.ErrRemoteRouteUnavailable) {
		return "unsupported"
	}
	var f *benchworkspace.Failure
	if errors.As(err, &f) {
		switch f.Code {
		case "watchers_off", "forbidden", "conflict":
			return f.Code
		case "workspace_not_found":
			return "not_found"
		case "invalid_request":
			return "invalid"
		}
	}
	return "unavailable"
}

func wholeSecond(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339)
}

// watchTarget checks the request's stage and returns the card's bench key, or a refusal code.
func (h *Handler) watchTarget(valid bool, tenantID, boardID, stationID, cardID string) (string, string) {
	switch {
	case h.installed() != nil:
		// A registry that changed since this handler was built answers as unavailable.
		return "", "unavailable"
	case !valid:
		return "", "invalid"
	case h.journaledStage(tenantID, boardID, stationID) == nil:
		return "", "unsupported"
	}
	return cardBenchKey(tenantID, boardID, cardID), ""
}

// Watch grants req.Principal read access to the card's bench until now + GrantHours, then asks
// benchd for a watcher certificate for req.PublicKey. benchd must advertise "watchers" first.
func (h *Handler) Watch(ctx context.Context, req WatchRequest) (WatchReply, error) {
	refused := func(code string) (WatchReply, error) { return WatchReply{State: "refused", Code: code}, nil }
	key, code := h.watchTarget(req.valid(), req.TenantID, req.BoardID, req.StationID, req.CardID)
	if code != "" {
		return refused(code)
	}
	// Asked fresh (an operator may have just turned watchers on or off); the answer refreshes the cache.
	list, err := h.features.read(ctx, h.client, h.clock(), true)
	var f *benchworkspace.Failure
	switch {
	case errors.As(err, &f) && (f.Code == "unavailable" || f.Code == "forbidden"):
		return refused(f.Code)
	case err != nil || !slices.Contains(list, "watchers"):
		return refused("watchers_off")
	}
	grant, err := h.client.RemoteGrantAdd(ctx, req.Principal, key, h.clock().Add(time.Duration(req.GrantHours)*time.Hour))
	if err != nil {
		return refused(watchRefusal(err))
	}
	c, err := h.client.WatcherCertificate(ctx, key, req.Principal, req.PublicKey)
	if err != nil {
		h.dropGrant(ctx, grant.GrantID)
		return refused(watchRefusal(err))
	}
	expires := c.GrantExpiresAt
	if expires.IsZero() {
		expires = grant.ExpiresAt
	}
	return WatchReply{State: "issued", GrantExpiresAt: wholeSecond(expires), Credential: &WatchCredentialWire{
		Certificate: c.Certificate, User: c.User, Address: c.Address, HostKey: c.HostKey, HostKeyFingerprint: c.HostKeyFingerprint,
		WorkingDirectory: c.WorkingDirectory, ValidBefore: wholeSecond(c.ValidBefore), GrantID: c.GrantID, Principal: c.Principal}}, nil
}

// dropGrant removes the grant Watch just added when no certificate came of it. benchd's grant_add
// always inserts a new row, so this never removes an older grant. Best-effort: a removal that
// fails leaves a grant that expires by itself and gives nothing without a certificate. Only the
// grant ID is logged; it is public.
func (h *Handler) dropGrant(ctx context.Context, grantID string) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	if err := h.client.RemoteGrantRemove(ctx, grantID); err != nil && !grantGone(err) {
		log.Printf("bench.watch: no certificate issued; grant %s not removed, it expires by itself", grantID)
		return
	}
	log.Printf("bench.watch: no certificate issued; grant %s removed", grantID)
}

// grantGone is a removal refused because the grant no longer exists (it expired, or another
// removal won the race): what the removal wanted.
func grantGone(err error) bool {
	var f *benchworkspace.Failure
	return errors.As(err, &f) && f.Code == "not_found"
}

// Unwatch removes every grant benchd lists for req.Principal on the card's bench (benchd lists only
// the grants this node may remove), one by one.
func (h *Handler) Unwatch(ctx context.Context, req UnwatchRequest) (UnwatchReply, error) {
	key, code := h.watchTarget(req.valid(), req.TenantID, req.BoardID, req.StationID, req.CardID)
	if code != "" {
		return UnwatchReply{State: "refused", Code: code}, nil
	}
	grants, err := h.client.RemoteGrantList(ctx, req.Principal, key)
	if err != nil {
		return UnwatchReply{State: "refused", Code: watchRefusal(err)}, nil
	}
	removed := 0
	for _, g := range grants {
		if err := h.client.RemoteGrantRemove(ctx, g.GrantID); err != nil && !grantGone(err) {
			return UnwatchReply{State: "refused", Code: watchRefusal(err), Removed: removed}, nil
		}
		removed++
	}
	if removed == 0 {
		return UnwatchReply{State: "absent"}, nil
	}
	return UnwatchReply{State: "revoked", Removed: removed}, nil
}
