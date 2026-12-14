package nodebroker

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

type innerRec struct{ verbs []string }

func (i *innerRec) Handle(_ context.Context, verb string, _ json.RawMessage, _ func(int, string, bool, string) error) (any, bool, error) {
	i.verbs = append(i.verbs, verb)
	return "inner", false, nil
}

func nodeBrokerFixtures(t *testing.T) map[string]json.RawMessage {
	t.Helper()
	b, err := os.ReadFile(fixture)
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		P map[string]json.RawMessage `json:"nodeBrokerParams"`
	}
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	return f.P
}

// The hub's node-broker fixtures decode strictly into the node's structs and reach the node
// broker; the station handler never sees them.
func TestHubFixturesReachTheNodeBrokerNotTheStationHandler(t *testing.T) {
	r := newRig(t, true)
	inner := &innerRec{}
	h := NewHandler(inner, r.svc)
	fx := nodeBrokerFixtures(t)
	for _, verb := range []string{"forge.api.deliver", "forge.api.verify", "forge.api.revoke", "forge.api.status"} {
		if _, _, err := h.Handle(t.Context(), verb, fx[verb], nil); err != nil {
			t.Fatalf("%s: %v", verb, err)
		}
	}
	if len(inner.verbs) != 0 {
		t.Fatalf("station handler saw %v", inner.verbs)
	}
	want := "open:forge:" + prn + ",access,forget:forge:" + prn + ",key"
	if got := strings.Join(r.stk.calls, ","); got != want {
		t.Fatalf("calls = %s\nwant    %s", got, want)
	}
}

func TestStationFramesAndOtherVerbsPassThrough(t *testing.T) {
	inner := &innerRec{}
	h := NewHandler(inner, newRig(t, false).svc)
	for verb, raw := range map[string]string{
		"forge.api.status":  `{"stationId":"stn_1"}`,
		"forge.api.revoke":  `{"stationId":"stn_1","grantId":"fag_x","target":"station"}`,
		"workspace.list":    `{"target":"node-broker"}`,
		"forge.api.deliver": `not json`,
	} {
		if _, _, err := h.Handle(t.Context(), verb, json.RawMessage(raw), nil); err != nil {
			t.Fatal(err)
		}
	}
	if len(inner.verbs) != 4 {
		t.Fatalf("inner saw %v", inner.verbs)
	}
}

func TestUnregisteredStatusFrameIsRefusedWithTheCode(t *testing.T) {
	h := NewHandler(&innerRec{}, newRig(t, false).svc)
	_, _, err := h.Handle(t.Context(), "forge.api.status", nodeBrokerFixtures(t)["forge.api.status"], nil)
	if err == nil || !strings.HasPrefix(err.Error(), CodeUnregistered+":") {
		t.Fatalf("err = %v", err)
	}
}

func TestNodeBrokerFramesAreDecodedStrictly(t *testing.T) {
	r := newRig(t, true)
	h := NewHandler(&innerRec{}, r.svc)
	for _, raw := range []string{
		`{"target":"node-broker","principal":"` + prn + `","grantId":"fag_x","token":"abc"}`,
		`{"target":"node-broker","principal":"` + prn + `","grantId":"fag_x","stationId":"stn_1"}`,
	} {
		_, _, err := h.Handle(t.Context(), "forge.api.revoke", json.RawMessage(raw), nil)
		if err == nil || !strings.HasPrefix(err.Error(), "invalid-params") {
			t.Fatalf("%s: err = %v", raw, err)
		}
	}
	if len(r.stk.calls) != 0 {
		t.Fatal("stk ran")
	}
}
