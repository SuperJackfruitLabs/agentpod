package benchdispatch

import (
	"net/http"
	"reflect"
	"sync"
	"testing"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchworkspace"
)

// The grouped launch's create carries the journaled spec's labels, and only
// the card's own: {"board": board, "card": card}. With none, no labels go out.
func TestSourceCreateCarriesSpecLabels(t *testing.T) {
	for _, labelled := range []bool{false, true} {
		trial := sourceFixture(t, true)
		var want map[string]string
		if labelled {
			want = map[string]string{"board": trial.spec.Identity.BoardID, "card": trial.spec.Identity.CardID}
			trial.spec.Labels = want
		}
		var mu sync.Mutex
		var sent map[string]string
		creates := 0
		trial.intercept = func(_ http.ResponseWriter, _ *http.Request, r benchworkspace.Request) bool {
			if r.Operation == "create" {
				mu.Lock()
				sent, creates = r.Labels, creates+1
				mu.Unlock()
			}
			return false
		}
		if _, err := trial.coordinator.Prepare(t.Context(), trial.spec, trial.task); err != nil {
			t.Fatal(labelled, err)
		}
		if creates != 1 || !reflect.DeepEqual(sent, want) {
			t.Fatalf("labelled %v: create sent %v", labelled, sent)
		}
	}
}

// A spec's labels are the card's exactly, on a create; anything else is not a spec.
func TestSourceSpecLabelsAreTheCards(t *testing.T) {
	trial := sourceFixture(t, true)
	spec := trial.spec
	spec.Labels = map[string]string{"board": spec.Identity.BoardID, "card": spec.Identity.CardID}
	if !validSourceSpec(spec) {
		t.Fatal("the card's labels refused")
	}
	for _, bad := range []map[string]string{
		{"board": spec.Identity.BoardID},
		{"board": spec.Identity.BoardID, "card": "card_OTHER1"},
		{"board": spec.Identity.BoardID, "card": spec.Identity.CardID, "extra": "x"},
		{},
	} {
		spec.Labels = bad
		if validSourceSpec(spec) {
			t.Fatal("labels accepted", bad)
		}
	}
	notCreate := sourceFixture(t, false).spec
	notCreate.Labels = map[string]string{"board": notCreate.Identity.BoardID, "card": notCreate.Identity.CardID}
	if validSourceSpec(notCreate) {
		t.Fatal("labels accepted on a spec that does not create")
	}
	// The create request matches the spec only with the spec's labels.
	spec.Labels = map[string]string{"board": spec.Identity.BoardID, "card": spec.Identity.CardID}
	request := CreateRequest(spec, trial.coordinator.Repositories)
	if !sourceRequestMatches(spec, "create", request) {
		t.Fatal("the formed create does not match its spec")
	}
	request.Labels = nil
	if sourceRequestMatches(spec, "create", request) {
		t.Fatal("a create without the spec's labels matched")
	}
}
