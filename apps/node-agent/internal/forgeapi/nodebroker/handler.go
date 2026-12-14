package nodebroker

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
)

// Inner is the gateway's Handler (internal/gateway), spelled out so this package does not import it.
type Inner interface {
	Handle(ctx context.Context, verb string, params json.RawMessage, emit func(seq int, chunk string, eof bool, enc string) error) (any, bool, error)
}

type frameHandler interface {
	HandleFrame(frameType, id string, raw json.RawMessage) error
}

// Handler answers the forge.api verbs whose frame says `target: "node-broker"` and hands every
// other frame to the wrapped handler untouched (station frames, and every other verb). Wrap it
// outside the station forge.api handler.
type Handler struct {
	inner Inner
	svc   *Service
}

// NewHandler wraps inner.
func NewHandler(inner Inner, svc *Service) *Handler { return &Handler{inner: inner, svc: svc} }

var forgeVerbs = map[string]bool{
	"forge.api.deliver": true, "forge.api.policy": true, "forge.api.verify": true,
	"forge.api.revoke": true, "forge.api.status": true,
}

func targetOf(params json.RawMessage) string {
	var t struct {
		Target string `json:"target"`
	}
	_ = json.Unmarshal(params, &t)
	return t.Target
}

func decodeStrict(raw json.RawMessage, v any) error {
	if len(bytes.TrimSpace(raw)) == 0 {
		return errors.New("missing params")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return err
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return errors.New("unexpected data after params")
	}
	return nil
}

func (h *Handler) Handle(ctx context.Context, verb string, params json.RawMessage, emit func(seq int, chunk string, eof bool, enc string) error) (any, bool, error) {
	if !forgeVerbs[verb] || targetOf(params) != Target {
		return h.inner.Handle(ctx, verb, params, emit)
	}
	bad := func(err error) (any, bool, error) { return nil, false, fmt.Errorf("invalid-params: %s: %w", verb, err) }
	reply := func(ack any, err error) (any, bool, error) {
		if err != nil {
			return nil, false, err
		}
		return ack, false, nil
	}
	switch verb {
	case "forge.api.deliver":
		var p DeliverParams
		if err := decodeStrict(params, &p); err != nil {
			return bad(err)
		}
		ack, err := h.svc.Deliver(ctx, p)
		return reply(ack, err)
	case "forge.api.policy":
		var p PolicyParams
		if err := decodeStrict(params, &p); err != nil {
			return bad(err)
		}
		ack, err := h.svc.Policy(ctx, p)
		return reply(ack, err)
	case "forge.api.verify":
		var p VerifyParams
		if err := decodeStrict(params, &p); err != nil {
			return bad(err)
		}
		ack, err := h.svc.Verify(ctx, p)
		return reply(ack, err)
	case "forge.api.revoke":
		var p RevokeParams
		if err := decodeStrict(params, &p); err != nil {
			return bad(err)
		}
		ack, err := h.svc.Revoke(ctx, p)
		return reply(ack, err)
	default:
		var p StatusParams
		if err := decodeStrict(params, &p); err != nil {
			return bad(err)
		}
		ack, err := h.svc.Status(ctx, p)
		return reply(ack, err)
	}
}

// HandleFrame forwards, as every wrapping handler must.
func (h *Handler) HandleFrame(frameType, id string, raw json.RawMessage) error {
	if fh, ok := h.inner.(frameHandler); ok {
		return fh.HandleFrame(frameType, id, raw)
	}
	return nil
}
