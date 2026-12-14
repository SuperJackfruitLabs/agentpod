package nodebroker

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/forgeapi"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/stkclient"
)

const (
	prn      = "prn_0123456789abcdef0123"
	envelope = "stk-handover-v1:c2VhbGVkLWZpeHR1cmUtbm90LWEtcmVhbC10b2tlbg=="
	fixture  = "../../../../../packages/contract/fixtures/forge-api/frames.json"
)

type fakeBroker struct {
	mu        sync.Mutex
	calls     []string
	envelopes []string
	keyErr    error
	openErr   error
	forgetErr error
	loaded    bool
	loadErr   error
}

func (f *fakeBroker) rec(s string) { f.mu.Lock(); f.calls = append(f.calls, s); f.mu.Unlock() }

func (f *fakeBroker) HandoverKey(context.Context) (string, error) {
	f.rec("key")
	return "stk-handover-v1:PUB", f.keyErr
}
func (f *fakeBroker) HandoverOpenFor(_ context.Context, svc, p, env string) error {
	f.rec("open:" + svc + ":" + p)
	f.envelopes = append(f.envelopes, env)
	return f.openErr
}
func (f *fakeBroker) ForgetFor(_ context.Context, svc, p string) error {
	f.rec("forget:" + svc + ":" + p)
	return f.forgetErr
}
func (f *fakeBroker) AccessLoaded(context.Context) (bool, error) {
	f.rec("access")
	return f.loaded, f.loadErr
}

type rig struct {
	svc  *Service
	stk  *fakeBroker
	dir  string
	argv [][]string
}

func newRig(t *testing.T, register bool) *rig {
	t.Helper()
	dir := t.TempDir()
	r := &rig{stk: &fakeBroker{loaded: true}, dir: dir}
	r.svc = &Service{
		Registry: Registry{Path: filepath.Join(dir, "node-broker.json")},
		NewClient: func(argv []string) (stkclient.BrokerClient, error) {
			r.argv = append(r.argv, argv)
			return r.stk, nil
		},
	}
	if register {
		if err := r.svc.Registry.Save(Registration{Service: "forge", StkCommand: []string{"sudo", "-n", "-u", "stk", "/usr/local/bin/stk"}}); err != nil {
			t.Fatal(err)
		}
	}
	return r
}

func deliverFrame() DeliverParams {
	return DeliverParams{
		Target: "node-broker", Principal: prn, GrantID: "fag_fedcba9876543210fedcba9876543210",
		Provider: "forgejo", Instance: "https://forge.example.com", Mode: "minted", ServiceName: "forge",
		Preset: "pull-requests", Sealed: forgeapi.Sealed(envelope), ExpectLogin: "coder-1",
	}
}

func codeOf(err error) string {
	var ce *forgeapi.CodedError
	if errors.As(err, &ce) {
		return ce.Code
	}
	return ""
}

func TestDeliverOpensIntoThePrincipalSlotAndWritesNoPolicy(t *testing.T) {
	r := newRig(t, true)
	ack, err := r.svc.Deliver(t.Context(), deliverFrame())
	if err != nil {
		t.Fatal(err)
	}
	if !ack.OK || !ack.Stored || ack.Isolation != "same-user" {
		t.Fatalf("ack = %+v", ack)
	}
	if got := strings.Join(r.stk.calls, ","); got != "open:forge:"+prn {
		t.Fatalf("calls = %s", got)
	}
	if r.stk.envelopes[0] != envelope {
		t.Fatal("envelope not passed through")
	}
	if len(r.argv) != 1 || r.argv[0][0] != "sudo" {
		t.Fatalf("argv = %v", r.argv)
	}
	entries, _ := os.ReadDir(r.dir)
	for _, e := range entries {
		if e.Name() != "node-broker.json" {
			t.Fatalf("deliver wrote %s", e.Name())
		}
	}
}

func TestUnregisteredNodeBrokerIsRefusedBeforeStkRuns(t *testing.T) {
	r := newRig(t, false)
	if _, err := r.svc.Deliver(t.Context(), deliverFrame()); codeOf(err) != CodeUnregistered {
		t.Fatalf("deliver err = %v", err)
	}
	if _, err := r.svc.Status(t.Context(), StatusParams{Target: "node-broker"}); codeOf(err) != CodeUnregistered {
		t.Fatalf("status err = %v", err)
	}
	if _, err := r.svc.Verify(t.Context(), VerifyParams{Target: "node-broker", Principal: prn, GrantID: "fag_x", ExpectLogin: "coder-1"}); codeOf(err) != CodeUnregistered {
		t.Fatalf("verify err = %v", err)
	}
	if _, err := r.svc.Revoke(t.Context(), RevokeParams{Target: "node-broker", Principal: prn, GrantID: "fag_x"}); codeOf(err) != CodeUnregistered {
		t.Fatalf("revoke err = %v", err)
	}
	if len(r.stk.calls) != 0 || len(r.argv) != 0 {
		t.Fatal("stk was touched")
	}
}

func TestMalformedFramesAreRefusedBeforeStkRuns(t *testing.T) {
	r := newRig(t, true)
	for _, mut := range []func(*DeliverParams){
		func(p *DeliverParams) { p.Principal = "" },
		func(p *DeliverParams) { p.Principal = "prn_ABCDEF0123456789abcd" },
		func(p *DeliverParams) { p.Principal = "agent-1" },
		func(p *DeliverParams) { p.Sealed = "plain-token" },
		func(p *DeliverParams) { p.Sealed = forgeapi.Sealed(forgeapi.HandoverPrefix) },
		func(p *DeliverParams) {
			p.Sealed = forgeapi.Sealed(forgeapi.HandoverPrefix + strings.Repeat("a", forgeapi.SealedMax))
		},
		func(p *DeliverParams) { p.GrantID = "" },
		func(p *DeliverParams) { p.ServiceName = "other" },
	} {
		p := deliverFrame()
		mut(&p)
		if _, err := r.svc.Deliver(t.Context(), p); codeOf(err) != "invalid-params" {
			t.Fatalf("frame %+v: err = %v", p, err)
		}
	}
	if len(r.stk.calls) != 0 {
		t.Fatalf("stk ran: %v", r.stk.calls)
	}
}

func TestDeliverFailureNamesTheCodeAndNeverTheEnvelope(t *testing.T) {
	r := newRig(t, true)
	r.stk.openErr = errors.New("stk handover open: exit 1: " + envelope)
	_, err := r.svc.Deliver(t.Context(), deliverFrame())
	if codeOf(err) != "handover-failed" {
		t.Fatalf("err = %v", err)
	}
	if strings.Contains(err.Error(), "c2VhbGVkLWZpeHR1cmUtbm90LWEtcmVhbC10b2tlbg") {
		t.Fatalf("error leaks the envelope: %v", err)
	}
}

func TestStatusReportsRegisteredKeyAndSameUserIsolation(t *testing.T) {
	r := newRig(t, true)
	ack, err := r.svc.Status(t.Context(), StatusParams{Target: "node-broker"})
	if err != nil {
		t.Fatal(err)
	}
	if ack.Target != "node-broker" || !ack.Registered || ack.PublicKey != "stk-handover-v1:PUB" || ack.Isolation != "same-user" {
		t.Fatalf("ack = %+v", ack)
	}
	b, _ := json.Marshal(ack)
	var raw, want map[string]any
	_ = json.Unmarshal(b, &raw)
	f, err := os.ReadFile(fixture)
	if err != nil {
		t.Fatal(err)
	}
	var fx struct {
		R map[string]map[string]any `json:"nodeBrokerResults"`
	}
	if err := json.Unmarshal(f, &fx); err != nil {
		t.Fatal(err)
	}
	want = fx.R["forge.api.status"]
	for k, v := range want {
		if k == "grants" {
			if g, _ := raw[k].([]any); g == nil || len(g) != 0 {
				t.Fatalf("grants = %v", raw[k])
			}
			continue
		}
		if raw[k] != v {
			t.Fatalf("ack[%q] = %v, fixture %v", k, raw[k], v)
		}
	}
	r.stk.keyErr = errors.New("boom")
	if _, err := r.svc.Status(t.Context(), StatusParams{Target: "node-broker"}); codeOf(err) != "handover-key-failed" {
		t.Fatalf("key error = %v", err)
	}
}

func TestRevokeForgetsThePrincipalSlotAndNotFoundIsSuccess(t *testing.T) {
	r := newRig(t, true)
	ack, err := r.svc.Revoke(t.Context(), RevokeParams{Target: "node-broker", Principal: prn, GrantID: "fag_x"})
	if err != nil || !ack.Removed {
		t.Fatalf("ack = %+v err = %v", ack, err)
	}
	if got := strings.Join(r.stk.calls, ","); got != "forget:forge:"+prn {
		t.Fatalf("calls = %s", got)
	}
	r.stk.forgetErr = errors.New("stk forget: exit 1: " + prn + " has no credential of its own for forge here, so there is nothing to withdraw")
	ack, err = r.svc.Revoke(t.Context(), RevokeParams{Target: "node-broker", Principal: prn, GrantID: "fag_x"})
	if err != nil || ack.Removed {
		t.Fatalf("not-found: ack = %+v err = %v", ack, err)
	}
	r.stk.forgetErr = errors.New("stk forget: exit 1: [redacted] is not connected here")
	if _, err := r.svc.Revoke(t.Context(), RevokeParams{Target: "node-broker", Principal: prn, GrantID: "fag_x"}); codeOf(err) != "revoke-failed" {
		t.Fatalf("loose not-found match: %v", err)
	}
	r.stk.forgetErr = errors.New("stk forget: exit 1: disk on fire")
	if _, err := r.svc.Revoke(t.Context(), RevokeParams{Target: "node-broker", Principal: prn, GrantID: "fag_x"}); codeOf(err) != "revoke-failed" {
		t.Fatalf("err = %v", err)
	}
	if _, err := r.svc.Revoke(t.Context(), RevokeParams{Target: "node-broker", Principal: "bad", GrantID: "fag_x"}); codeOf(err) != "invalid-params" {
		t.Fatalf("bad principal: %v", err)
	}
}

func TestVerifyIsAcceptedAndLoadedNotAnEndToEndRead(t *testing.T) {
	r := newRig(t, true)
	ack, err := r.svc.Verify(t.Context(), VerifyParams{Target: "node-broker", Principal: prn, GrantID: "fag_x", ExpectLogin: "coder-1"})
	if err != nil || !ack.OK || ack.Isolation != "same-user" || ack.Reason != "slot-accepted-access-loaded" {
		t.Fatalf("ack = %+v err = %v", ack, err)
	}
	if ack.Login != "" || ack.IsolationDetail != "" {
		t.Fatalf("verify claimed more than it checked: %+v", ack)
	}
	b, _ := json.Marshal(ack)
	f, _ := os.ReadFile(fixture)
	var fx struct {
		R map[string]json.RawMessage `json:"nodeBrokerResults"`
	}
	_ = json.Unmarshal(f, &fx)
	var got, want map[string]any
	_ = json.Unmarshal(b, &got)
	_ = json.Unmarshal(fx.R["forge.api.verify"], &want)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ack %v, fixture %v", got, want)
	}
	if got := strings.Join(r.stk.calls, ","); got != "access" {
		t.Fatalf("calls = %s", got)
	}
	r.stk.loaded = false
	ack, err = r.svc.Verify(t.Context(), VerifyParams{Target: "node-broker", Principal: prn, GrantID: "fag_x", ExpectLogin: "coder-1"})
	if err != nil || ack.OK || ack.Reason != "access-not-loaded" {
		t.Fatalf("not loaded: ack = %+v err = %v", ack, err)
	}
}

func TestPolicyIsRefusedAsOperatorOwned(t *testing.T) {
	r := newRig(t, true)
	ack, err := r.svc.Policy(t.Context(), PolicyParams{Target: "node-broker", GrantID: "fag_x", Preset: "read"})
	if err != nil || ack.OK || !strings.Contains(ack.Error, "operator-owned-policy") {
		t.Fatalf("ack = %+v err = %v", ack, err)
	}
	if len(r.stk.calls) != 0 {
		t.Fatal("stk ran")
	}
}

func TestRegistryRoundTripsAndRefusesUnsafeFiles(t *testing.T) {
	dir := t.TempDir()
	reg := Registry{Path: filepath.Join(dir, "sub", "nb.json")}
	if _, ok, err := reg.Load(); ok || err != nil {
		t.Fatalf("empty load = %v, %v", ok, err)
	}
	if err := reg.Save(Registration{Service: "forge"}); err == nil {
		t.Fatal("empty stk command accepted")
	}
	if err := reg.Save(Registration{Service: "bad name", StkCommand: []string{"stk"}}); err == nil {
		t.Fatal("bad service accepted")
	}
	want := Registration{Service: "forge", StkCommand: []string{"sudo", "-n", "stk"}}
	if err := reg.Save(want); err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(reg.Path)
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %v, %v", st, err)
	}
	got, ok, err := reg.Load()
	if err != nil || !ok || got.Service != "forge" || strings.Join(got.StkCommand, " ") != "sudo -n stk" {
		t.Fatalf("load = %+v %v %v", got, ok, err)
	}
	if err := os.Chmod(reg.Path, 0o666); err != nil {
		t.Fatal(err)
	}
	if _, _, err := reg.Load(); err == nil {
		t.Fatal("group/world-writable registry accepted")
	}
	_ = os.Chmod(reg.Path, 0o600)
	link := Registry{Path: filepath.Join(dir, "link.json")}
	if err := os.Symlink(reg.Path, link.Path); err != nil {
		t.Fatal(err)
	}
	if _, _, err := link.Load(); err == nil {
		t.Fatal("a symlinked registry was followed")
	}
	if err := reg.Remove(); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := reg.Load(); ok {
		t.Fatal("still registered")
	}
	if err := reg.Remove(); err != nil {
		t.Fatalf("second remove: %v", err)
	}
}

func TestSplitCommandIsPlainWhitespaceArgv(t *testing.T) {
	got, err := SplitCommand("  sudo -n  -u stk env STK_HOME=/var/lib/stk /usr/local/bin/stk ")
	if err != nil || len(got) != 7 || got[0] != "sudo" || got[6] != "/usr/local/bin/stk" {
		t.Fatalf("got %v %v", got, err)
	}
	for _, bad := range []string{"", "   ", "stk; rm -rf /", "stk $(id)", "'stk' x", "stk | cat"} {
		if _, err := SplitCommand(bad); err == nil {
			t.Fatalf("%q accepted", bad)
		}
	}
}
