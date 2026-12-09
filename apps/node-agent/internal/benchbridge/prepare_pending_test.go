package benchbridge

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchcoordinatorwire"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchdispatch"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchlaunch"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchremote"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchworkspace"
)

// A remote stage whose registry repository has no base (the hub omits it when the stage sets
// none, and SuperBench then uses its own default) left a card's first prepare reserved forever:
// the node chose a spec its own intent journal refused, answered pending, logged nothing, and
// never sent SuperBench a create. Every hub re-send repeated the same status read and stopped.

// benchd is a fake SuperBench: status answers not_found (the card has no bench yet), or fails
// when failStatus is set; a create is recorded and refused.
type benchd struct {
	mu         sync.Mutex
	operations []string
	creates    []map[string]any
	failStatus bool
}

func (b *benchd) seen() ([]string, []map[string]any) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]string(nil), b.operations...), append([]map[string]any(nil), b.creates...)
}

// servingNode is a node whose registry serves one remote-v1 profile with one repository of the
// given base, a hub that answers every current check `current`, and the fake benchd. It returns
// the prepare for that profile's exact target.
func servingNode(t *testing.T, base string, bench *benchd) (*Handler, []byte, benchcoordinatorwire.Request) {
	t.Helper()
	path, registry := registryFixture(t)
	dir, err := os.MkdirTemp("", "bpp")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	registry.Socket = filepath.Join(dir, "s")
	p := &registry.Profiles[0]
	p.Launch, p.Arguments, p.Environment = benchremote.Mode, []string{}, map[string]string{}
	p.Repositories = []LocalRepository{{Name: "api", Repository: "/fixture/repo", Base: base, ObjectFormat: "sha1"}}
	writeRegistry(t, path, registry)
	registry, digest, err := readRegistry(path, registry.NodeID)
	if err != nil {
		t.Fatalf("a registry with base %q refused: %v", base, err)
	}

	absent := corpusFailure(t, "error-404-not_found")
	listener, err := (&net.ListenConfig{}).Listen(context.Background(), "unix", registry.Socket)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{ReadHeaderTimeout: time.Minute, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/v2/remote/") {
			w.WriteHeader(404) // no remote features: no labels on a create
			return
		}
		raw, _ := io.ReadAll(r.Body)
		var req map[string]any
		_ = json.Unmarshal(raw, &req)
		op, _ := req["operation"].(string)
		bench.mu.Lock()
		bench.operations = append(bench.operations, op)
		if op == "create" {
			bench.creates = append(bench.creates, req)
		}
		fail := bench.failStatus
		bench.mu.Unlock()
		if op == "status" && !fail {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(absent.status)
			_, _ = w.Write(absent.body)
			return
		}
		w.WriteHeader(503)
	})}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	client, err := benchworkspace.NewClient(registry.Socket, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.Close)

	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(io.LimitReader(r.Body, 65537))
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(decisionFor(t, raw))
	}))
	t.Cleanup(hub.Close)
	current, err := NewHubCurrent(hub.URL, registry.NodeID, "synthetic-private")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(current.Close)

	// The fixture prepare, aimed at this registry's exact target and profile.
	fixture, _ := prepareFixture(t)
	var value map[string]any
	if err := json.Unmarshal(fixture, &value); err != nil {
		t.Fatal(err)
	}
	value["target"] = registry.target(registry.Profiles[0], digest)
	value["task"].(map[string]any)["profile_id"] = registry.Profiles[0].ID
	raw, _ := json.Marshal(value)
	request, err := benchcoordinatorwire.ParseRequest(raw)
	if err != nil {
		t.Fatal(err)
	}
	h := &Handler{registryPath: path, registry: registry, registrySHA: digest, current: current, client: client}
	if _, err := h.profile(request); err != nil {
		t.Fatal("fixture: the registry does not serve the prepare", err)
	}
	return h, raw, request
}

func captureLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	var buf bytes.Buffer
	prior, flags := log.Writer(), log.Flags()
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(prior); log.SetFlags(flags) })
	return &buf
}

func TestAFirstPrepareWithNoBaseCreatesTheBench(t *testing.T) {
	bench := &benchd{}
	h, raw, request := servingNode(t, "", bench)
	_, _ = h.serve(context.Background(), request, raw)
	intent, err := IntentStore{Root: h.registry.IntentRoot}.Read(context.Background(), request)
	if err != nil {
		t.Fatal(err)
	}
	operations, creates := bench.seen()
	if intent.Phase == "reserved" || intent.Spec == nil {
		t.Fatalf("the prepare stayed reserved; benchd saw %v", operations)
	}
	if intent.Spec.Repositories[0].Base != "" || !intent.Spec.Create {
		t.Fatal("the journaled spec is not the registry's", intent.Spec.Repositories[0].Base, intent.Spec.Create)
	}
	if len(creates) != 1 {
		t.Fatalf("SuperBench was never asked to create the bench; it saw %v", operations)
	}
	// No base is sent: SuperBench uses its own default, as the registry meant.
	for _, repo := range creates[0]["repositories"].([]any) {
		if _, present := repo.(map[string]any)["base"]; present {
			t.Fatal("a create named a base the registry never set", repo)
		}
	}
}

// The same with a base: unchanged.
func TestAFirstPrepareWithABaseStillCreatesTheBench(t *testing.T) {
	bench := &benchd{}
	h, raw, request := servingNode(t, "main", bench)
	_, _ = h.serve(context.Background(), request, raw)
	if _, creates := bench.seen(); len(creates) != 1 || creates[0]["repositories"].([]any)[0].(map[string]any)["base"] != "main" {
		t.Fatal("a create lost its base", creates)
	}
}

// A choice the node's own journal refuses can never resolve, since the same prepare chooses the
// same again. It is a named terminal refusal (the hub fails the attempt with the reason), never a
// pending that is re-sent forever.
func TestAnUnbuildableChoiceIsRefusedNotParked(t *testing.T) {
	s := intentStore(t)
	raw, request := prepareFixture(t)
	_, err := s.Resolve(context.Background(), raw, func(context.Context) (benchdispatch.SourceSpec, benchdispatch.SourceTask, error) {
		spec, task := intentChoice(request)
		spec.Repositories[0].ObjectFormat = "md5"
		return spec, task, nil
	})
	if code, ok := benchlaunch.RefusalCode(err); !ok || code != "unsupported" {
		t.Fatal("an unbuildable choice was not refused", err)
	}
	if intent, err := s.Read(context.Background(), request); err != nil || intent.Phase != "reserved" || intent.Spec != nil {
		t.Fatal("an unbuildable choice was recorded")
	}
	response, _ := failed(request, err)
	if response.State != "refused" || response.Code != "unsupported" || response.Detail == nil || response.Detail.Message == "" {
		t.Fatalf("the refusal does not reach the wire named: %+v", response)
	}
	// The wire's own parser accepts it, reason and all.
	wire, _ := json.Marshal(response)
	if parsed, err := benchcoordinatorwire.ParseResponse(wire, request); err != nil || parsed.Detail == nil || parsed.Detail.Message != response.Detail.Message {
		t.Fatal("the named refusal is not a valid reply", err)
	}
}

// A prepare that stays pending says so in the node's log, every time, with its attempt.
func TestAPendingPrepareIsLogged(t *testing.T) {
	buf := captureLog(t)
	bench := &benchd{failStatus: true}
	h, raw, request := servingNode(t, "main", bench)
	response, _ := h.serve(context.Background(), request, raw)
	if response.State != "pending" {
		t.Fatal("a failed bench status did not park the prepare", response.State)
	}
	got := buf.String()
	if !strings.Contains(got, "bench.prepare: attempt "+request.Identity.AttemptID) || !strings.Contains(got, "stays pending") ||
		!strings.Contains(got, "bench choice failed") {
		t.Fatalf("the pending prepare was not logged: %q", got)
	}
	if strings.Contains(got, "synthetic-private") || strings.Contains(got, request.Task.Prompt) {
		t.Fatal("the log carries private text")
	}
}
