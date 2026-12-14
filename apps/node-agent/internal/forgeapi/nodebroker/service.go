package nodebroker

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/forgeapi"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/stkclient"
)

// CodeUnregistered is the refusal for a node-broker frame on a node with no registered broker
// (NODE_BROKER_UNREGISTERED in the hub's grant-node.ts).
const CodeUnregistered = "node-broker-unregistered"

// Target is the frame's `target` value this package serves.
const Target = "node-broker"

// isolation is always same-user: the agents of a node share the broker's uid boundary, and the hub
// is never told more protection than there is.
const isolation = "same-user"

// Service runs the forge.api verbs for the node broker. Nothing here touches a policy file.
type Service struct {
	Registry Registry
	// NewClient builds the stk client for a registered command prefix, per call.
	NewClient func(argv []string) (stkclient.BrokerClient, error)
}

// StatusAck answers a node-broker forge.api.status (the contract's ForgeApiStatusResult).
type StatusAck struct {
	Grants     []forgeapi.StatusGrant `json:"grants"`
	PublicKey  string                 `json:"publicKey"`
	Target     string                 `json:"target"`
	Registered bool                   `json:"registered"`
	Isolation  string                 `json:"isolation"`
}

func invalid(format string, a ...any) error {
	return &forgeapi.CodedError{Code: "invalid-params", Err: fmt.Errorf(format, a...)}
}

func (s *Service) client() (stkclient.BrokerClient, Registration, error) {
	reg, ok, err := s.Registry.Load()
	if err != nil {
		return nil, Registration{}, &forgeapi.CodedError{Code: "node-broker-registry-invalid", Err: err}
	}
	if !ok {
		return nil, Registration{}, &forgeapi.CodedError{Code: CodeUnregistered, Err: errors.New("this node has no registered node broker")}
	}
	if s.NewClient == nil {
		return nil, Registration{}, &forgeapi.CodedError{Code: "stk-unavailable", Err: errors.New("node broker access is not configured on this node")}
	}
	c, err := s.NewClient(reg.StkCommand)
	if err != nil {
		return nil, Registration{}, &forgeapi.CodedError{Code: "stk-unavailable", Err: err}
	}
	return c, reg, nil
}

// stkCode maps "stk cannot be used at all" to the same stable codes the station verbs use.
func stkCode(err error, fallback string) string {
	switch {
	case errors.Is(err, stkclient.ErrStkMissing):
		return "stk-missing"
	case errors.Is(err, stkclient.ErrStkTooOld):
		return "stk-too-old"
	case errors.Is(err, stkclient.ErrStkNotRunnable):
		return "stk-not-runnable"
	}
	return fallback
}

func checkFrame(target, principal string) error {
	if target != Target {
		return invalid("not a node-broker frame")
	}
	if !stkclient.ValidPrincipal(principal) {
		return invalid("principal is not a principal id")
	}
	return nil
}

// Deliver opens the sealed envelope into the principal's slot. The frame is validated before the
// registry is read or stk is run.
func (s *Service) Deliver(ctx context.Context, p DeliverParams) (forgeapi.DeliverAck, error) {
	if err := checkFrame(p.Target, p.Principal); err != nil {
		return forgeapi.DeliverAck{}, err
	}
	if strings.TrimSpace(p.GrantID) == "" {
		return forgeapi.DeliverAck{}, invalid("grantId is required")
	}
	if !strings.HasPrefix(string(p.Sealed), forgeapi.HandoverPrefix) || len(p.Sealed) == len(forgeapi.HandoverPrefix) {
		return forgeapi.DeliverAck{}, invalid("sealed is not an stk handover envelope")
	}
	if len(p.Sealed) > forgeapi.SealedMax {
		return forgeapi.DeliverAck{}, invalid("sealed is larger than %d characters", forgeapi.SealedMax)
	}
	c, reg, err := s.client()
	if err != nil {
		return forgeapi.DeliverAck{}, err
	}
	if p.ServiceName != "" && p.ServiceName != reg.Service {
		return forgeapi.DeliverAck{}, invalid("serviceName does not match the registered node broker service")
	}
	if err := c.HandoverOpenFor(ctx, reg.Service, p.Principal, string(p.Sealed)); err != nil {
		return forgeapi.DeliverAck{}, &forgeapi.CodedError{Code: stkCode(err, "handover-failed"), Err: err}
	}
	return forgeapi.DeliverAck{OK: true, Stored: true, Isolation: isolation, IsolationDetail: "shared-uid"}, nil
}

// Policy refuses: the node broker's policy is the operator's.
func (s *Service) Policy(_ context.Context, p PolicyParams) (forgeapi.PolicyAck, error) {
	if p.Target != Target {
		return forgeapi.PolicyAck{}, invalid("not a node-broker frame")
	}
	return forgeapi.PolicyAck{OK: false, Error: "operator-owned-policy: the node broker's policy belongs to the operator; the node does not change it"}, nil
}

// Verify is deliberately narrower than the station verify: stk accepted the slot (deliver would
// have failed otherwise) and the broker has its access grants loaded. A read through the broker as
// the principal is not made here; the ack carries no login.
func (s *Service) Verify(ctx context.Context, p VerifyParams) (forgeapi.VerifyAck, error) {
	if err := checkFrame(p.Target, p.Principal); err != nil {
		return forgeapi.VerifyAck{}, err
	}
	if strings.TrimSpace(p.GrantID) == "" || strings.TrimSpace(p.ExpectLogin) == "" {
		return forgeapi.VerifyAck{}, invalid("grantId and expectLogin are required")
	}
	c, _, err := s.client()
	if err != nil {
		return forgeapi.VerifyAck{}, err
	}
	loaded, err := c.AccessLoaded(ctx)
	if err != nil {
		return forgeapi.VerifyAck{}, &forgeapi.CodedError{Code: stkCode(err, "verify-failed"), Err: err}
	}
	// Success says what was checked: no login, because no read was made as the principal.
	if loaded {
		return forgeapi.VerifyAck{OK: true, Isolation: isolation, Reason: "slot-accepted-access-loaded"}, nil
	}
	return forgeapi.VerifyAck{OK: false, Isolation: isolation, Reason: "access-not-loaded"}, nil
}

// Revoke forgets the principal's slot; a slot that is already gone is success.
func (s *Service) Revoke(ctx context.Context, p RevokeParams) (forgeapi.RevokeAck, error) {
	if err := checkFrame(p.Target, p.Principal); err != nil {
		return forgeapi.RevokeAck{}, err
	}
	if strings.TrimSpace(p.GrantID) == "" {
		return forgeapi.RevokeAck{}, invalid("grantId is required")
	}
	c, reg, err := s.client()
	if err != nil {
		return forgeapi.RevokeAck{}, err
	}
	if err := c.ForgetFor(ctx, reg.Service, p.Principal); err != nil {
		if nothingToWithdraw(err, reg.Service) {
			return forgeapi.RevokeAck{Removed: false}, nil
		}
		return forgeapi.RevokeAck{}, &forgeapi.CodedError{Code: stkCode(err, "revoke-failed"), Err: err}
	}
	return forgeapi.RevokeAck{Removed: true}, nil
}

// nothingToWithdraw matches stk's exact not-found answer for a principal slot ("<principal> has no
// credential of its own for <service> here, so there is nothing to withdraw"). The principal is
// left out: the client's scrub redacts any 24-character id.
func nothingToWithdraw(err error, service string) bool {
	return strings.Contains(err.Error(), "has no credential of its own for "+service+" here, so there is nothing to withdraw")
}

// Status answers whether a node broker is registered and its handover public key. Unregistered is
// the refusal CodeUnregistered, which the hub reads as "not registered".
func (s *Service) Status(ctx context.Context, p StatusParams) (StatusAck, error) {
	if p.Target != Target {
		return StatusAck{}, invalid("not a node-broker frame")
	}
	c, _, err := s.client()
	if err != nil {
		return StatusAck{}, err
	}
	key, err := c.HandoverKey(ctx)
	if err != nil {
		return StatusAck{}, &forgeapi.CodedError{Code: stkCode(err, "handover-key-failed"), Err: err}
	}
	return StatusAck{Grants: []forgeapi.StatusGrant{}, PublicKey: key, Target: Target, Registered: true, Isolation: isolation}, nil
}
