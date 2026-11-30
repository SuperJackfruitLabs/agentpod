package benchbridge

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchdispatch"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchlaunch"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchremote"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchworkspace"
)

// canned is one benchd reply: an HTTP status and its body.
type canned struct {
	status int
	body   []byte
}

// sent is one request the fake benchd received.
type sent struct {
	path string
	body map[string]any
}

// fakeBenchd answers the remote routes from per-path queues and every
// workspace request with not_found (the card has no bench yet).
type fakeBenchd struct {
	t      *testing.T
	mu     sync.Mutex
	queues map[string][]canned
	calls  []sent
	absent statusFailure
}

func (f *fakeBenchd) answer(path string, replies ...canned) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.queues[path] = append(f.queues[path], replies...)
}

func (f *fakeBenchd) sent() []sent {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]sent(nil), f.calls...)
}

func (f *fakeBenchd) count(path string) int {
	n := 0
	for _, c := range f.sent() {
		if c.path == path {
			n++
		}
	}
	return n
}

func (f *fakeBenchd) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	var body map[string]any
	_ = json.Unmarshal(raw, &body)
	f.mu.Lock()
	f.calls = append(f.calls, sent{path: r.URL.Path, body: body})
	var reply canned
	queue, remote := f.queues[r.URL.Path], strings.HasPrefix(r.URL.Path, "/v2/remote/")
	if remote && len(queue) > 0 {
		reply, f.queues[r.URL.Path] = queue[0], queue[1:]
	}
	f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	if !remote {
		w.WriteHeader(f.absent.status)
		_, _ = w.Write(f.absent.body)
		return
	}
	if reply.status == 0 {
		f.t.Error("unexpected benchd request", r.URL.Path, string(raw))
		w.WriteHeader(500)
		return
	}
	w.WriteHeader(reply.status)
	_, _ = w.Write(reply.body)
}

var watchCorpusOnce struct {
	sync.Once
	doc map[string]map[string]json.RawMessage
}

// fromCorpus is a named valid reply from the vendored treaty corpus, with the
// HTTP status its code pairs with.
func fromCorpus(t *testing.T, section, name string) canned {
	t.Helper()
	watchCorpusOnce.Do(func() {
		raw, err := os.ReadFile("../benchworkspace/testdata/remote-watch.json")
		if err != nil {
			return
		}
		var doc map[string]json.RawMessage
		_ = json.Unmarshal(raw, &doc)
		watchCorpusOnce.doc = map[string]map[string]json.RawMessage{}
		for _, s := range []string{"grant-response", "watch-response", "status-response"} {
			var sec struct{ Valid map[string]json.RawMessage }
			_ = json.Unmarshal(doc[s], &sec)
			watchCorpusOnce.doc[s] = sec.Valid
		}
	})
	body, ok := watchCorpusOnce.doc[section][name]
	if !ok {
		t.Fatal("no corpus reply", section, name)
	}
	var envelope struct {
		OK    bool
		Error struct{ Code string }
	}
	_ = json.Unmarshal(body, &envelope)
	status := map[string]int{"invalid_request": 400, "forbidden": 403, "not_found": 404, "workspace_not_found": 404,
		"watchers_off": 404, "conflict": 409, "unavailable": 503}[envelope.Error.Code]
	if envelope.OK {
		status = 200
	}
	return canned{status: status, body: body}
}

var watchNow = time.Date(2026, 11, 29, 12, 0, 0, 0, time.UTC)

// watchNode is a node with one stage of the given launch, an installed
// registry, a fixed clock and a fake benchd.
func watchNode(t *testing.T, launch string) (*Handler, *fakeBenchd) {
	t.Helper()
	path, registry := registryFixture(t)
	registry.Profiles[0].Launch = launch
	if launch == benchremote.Mode {
		registry.Profiles[0].Arguments = []string{}
	}
	writeRegistry(t, path, registry)
	installed, digest, err := readRegistry(path, registry.NodeID)
	if err != nil {
		t.Fatal(err)
	}
	dir, err := os.MkdirTemp("", "bbw")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	socket := filepath.Join(dir, "s")
	listener, err := (&net.ListenConfig{}).Listen(context.Background(), "unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	fake := &fakeBenchd{t: t, queues: map[string][]canned{}, absent: corpusFailure(t, "error-404-not_found")}
	server := &http.Server{ReadHeaderTimeout: time.Minute, Handler: fake}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	client, err := benchworkspace.NewClient(socket, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.Close)
	now := watchNow
	return &Handler{registryPath: path, registry: installed, registrySHA: digest, client: client, now: func() time.Time { return now }}, fake
}

const watchKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGNsaWVudC1rZXktZml4dHVyZQ"

func watchRequest(t *testing.T) WatchRequest {
	t.Helper()
	_, prepare := prepareFixture(t)
	return WatchRequest{TenantID: prepare.Target.TenantID, BoardID: prepare.Target.BoardID, StationID: prepare.Target.StationID,
		CardID: prepare.Identity.CardID, Principal: "agentpod:usr_1", PublicKey: watchKey, GrantHours: 8}
}

func unwatchRequest(t *testing.T) UnwatchRequest {
	w := watchRequest(t)
	return UnwatchRequest{TenantID: w.TenantID, BoardID: w.BoardID, StationID: w.StationID, CardID: w.CardID, Principal: w.Principal}
}

// The key is derived exactly as reclaim and prepare derive it, written out
// here independently: "cp_" + sha256(json([tenant, board, card])).
func TestWatchDerivesKeyLikeReclaim(t *testing.T) {
	h, fake := watchNode(t, benchlaunch.Mode)
	req := watchRequest(t)
	stable, _ := json.Marshal([]string{req.TenantID, req.BoardID, req.CardID})
	sum := sha256.Sum256(stable)
	want := "cp_" + hex.EncodeToString(sum[:])
	fake.answer(benchworkspace.PathRemoteStatus, fromCorpus(t, "status-response", "labels and watchers"))
	fake.answer(benchworkspace.PathRemoteGrants, fromCorpus(t, "grant-response", "added"))
	fake.answer(benchworkspace.PathRemoteWatch, fromCorpus(t, "watch-response", "issued"))
	if reply, err := h.Watch(context.Background(), req); err != nil || reply.State != "issued" {
		t.Fatalf("watch: %+v %v", reply, err)
	}
	for _, c := range fake.sent()[1:] {
		if c.body["key"] != want {
			t.Fatalf("%s sent key %v, want %s", c.path, c.body["key"], want)
		}
	}
	// A prepare of the same card chooses the same bench.
	_, prepare := prepareFixture(t)
	fake.answer(benchworkspace.PathRemoteStatus, fromCorpus(t, "status-response", "labels only"))
	spec, _, err := h.choose(context.Background(), prepare, h.registry.Profiles[0])
	if err != nil || spec.BenchKey != want {
		t.Fatalf("prepare key %q %v", spec.BenchKey, err)
	}
}

func TestWatchAddsGrantThenIssues(t *testing.T) {
	for _, launch := range []string{benchlaunch.Mode, benchremote.Mode} {
		h, fake := watchNode(t, launch)
		fake.answer(benchworkspace.PathRemoteStatus, fromCorpus(t, "status-response", "labels and watchers"))
		fake.answer(benchworkspace.PathRemoteGrants, fromCorpus(t, "grant-response", "added"))
		fake.answer(benchworkspace.PathRemoteWatch, fromCorpus(t, "watch-response", "issued"))
		reply, err := h.Watch(context.Background(), watchRequest(t))
		if err != nil || reply.State != "issued" || reply.Code != "" || reply.Credential == nil {
			t.Fatalf("%s: %+v %v", launch, reply, err)
		}
		calls := fake.sent()
		if len(calls) != 3 || calls[0].path != benchworkspace.PathRemoteStatus || calls[1].path != benchworkspace.PathRemoteGrants || calls[2].path != benchworkspace.PathRemoteWatch {
			t.Fatalf("%s: calls %+v", launch, calls)
		}
		add, cert := calls[1].body, calls[2].body
		if add["operation"] != "grant_add" || add["principal"] != "agentpod:usr_1" || add["expires_at"] != "2026-11-29T20:00:00Z" || add["scope"] != nil {
			t.Fatalf("%s: grant body %v", launch, add)
		}
		if cert["operation"] != "watcher_certificate" || cert["principal"] != "agentpod:usr_1" || cert["public_key"] != watchKey {
			t.Fatalf("%s: watch body %v", launch, cert)
		}
		want := WatchCredentialWire{Certificate: "ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQtdjAxQG9wZW5zc2guY29t",
			User: "b-0123456789abcdef0123456789abcdef", Address: "10.0.0.5:2222", HostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGhvc3Qta2V5LWZpeHR1cmU",
			HostKeyFingerprint: "SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG", WorkingDirectory: "/bounded/benches/card-1",
			ValidBefore: "2026-11-29T12:15:00Z", GrantID: "89abcdef0123456789abcdef01234567", Principal: "agentpod:usr_1"}
		if *reply.Credential != want || reply.GrantExpiresAt != "2026-11-29T20:00:00Z" {
			t.Fatalf("%s: reply %+v %s", launch, *reply.Credential, reply.GrantExpiresAt)
		}
	}
	// The hours asked for are the grant's: one hour is 13:00.
	h, fake := watchNode(t, benchlaunch.Mode)
	fake.answer(benchworkspace.PathRemoteStatus, fromCorpus(t, "status-response", "labels and watchers"))
	fake.answer(benchworkspace.PathRemoteGrants, fromCorpus(t, "grant-response", "added"))
	fake.answer(benchworkspace.PathRemoteWatch, fromCorpus(t, "watch-response", "issued for a grant that never expires"))
	req := watchRequest(t)
	req.GrantHours = 1
	reply, err := h.Watch(context.Background(), req)
	if err != nil || reply.State != "issued" || fake.sent()[1].body["expires_at"] != "2026-11-29T13:00:00Z" {
		t.Fatalf("one hour: %+v %v %v", reply, err, fake.sent()[1].body)
	}
}

func TestWatchRefusesUnknownProfile(t *testing.T) {
	for _, c := range []struct {
		launch string
		change func(*WatchRequest)
	}{
		{benchlaunch.Mode, func(r *WatchRequest) { r.StationID = "station-other" }},
		{benchlaunch.Mode, func(r *WatchRequest) { r.BoardID = "brd_OTHER1" }},
		{benchlaunch.Mode, func(r *WatchRequest) { r.TenantID = "tenant-other" }},
		{"", func(*WatchRequest) {}}, // the grouped launch keeps no per-bench journal
	} {
		h, fake := watchNode(t, c.launch)
		req := watchRequest(t)
		c.change(&req)
		reply, err := h.Watch(context.Background(), req)
		if err != nil || reply.State != "refused" || reply.Code != "unsupported" || len(fake.sent()) != 0 {
			t.Fatalf("launch %q: %+v %v, %d calls", c.launch, reply, err, len(fake.sent()))
		}
		un, err := h.Unwatch(context.Background(), UnwatchRequest{TenantID: req.TenantID, BoardID: req.BoardID, StationID: req.StationID, CardID: req.CardID, Principal: req.Principal})
		if err != nil || un.State != "refused" || un.Code != "unsupported" || len(fake.sent()) != 0 {
			t.Fatalf("unwatch launch %q: %+v %v", c.launch, un, err)
		}
	}
	// A request the verb refuses never reaches benchd either.
	h, fake := watchNode(t, benchlaunch.Mode)
	for _, change := range []func(*WatchRequest){
		func(r *WatchRequest) { r.GrantHours = 0 }, func(r *WatchRequest) { r.GrantHours = 25 },
		func(r *WatchRequest) { r.Principal = "a b" }, func(r *WatchRequest) { r.PublicKey = "" },
		func(r *WatchRequest) { r.PublicKey = watchKey + "\n" }, func(r *WatchRequest) { r.CardID = "card_x" },
	} {
		req := watchRequest(t)
		change(&req)
		if reply, err := h.Watch(context.Background(), req); err != nil || reply.State != "refused" || reply.Code != "invalid" {
			t.Fatalf("invalid request answered %+v %v", reply, err)
		}
	}
	if len(fake.sent()) != 0 {
		t.Fatal("an invalid request reached benchd")
	}
	// A registry changed since the handler was built answers unavailable.
	h.registrySHA = strings.Repeat("0", 64)
	if reply, _ := h.Watch(context.Background(), watchRequest(t)); reply.State != "refused" || reply.Code != "unavailable" {
		t.Fatalf("stale registry: %+v", reply)
	}
	if reply, _ := h.Unwatch(context.Background(), unwatchRequest(t)); reply.State != "refused" || reply.Code != "unavailable" {
		t.Fatalf("stale registry unwatch: %+v", reply)
	}
}

func TestWatchMapsWatchersOff(t *testing.T) {
	m2 := canned{200, []byte(`{"version":"superbench.remote.v1","operation":"remote_status","ok":true,"result":{"address":"10.0.0.5:2222","remote":[],"certificates":[],"sessions":[]}}`)}
	notFound := canned{404, []byte(`{"error":"not found"}`)}
	// Features without "watchers" (an M3 benchd with watchers off, an M2 benchd, remote access off): no grant call.
	for name, status := range map[string]canned{"labels only": fromCorpus(t, "status-response", "labels only"), "m2": m2, "404": notFound} {
		h, fake := watchNode(t, benchlaunch.Mode)
		fake.answer(benchworkspace.PathRemoteStatus, status)
		reply, err := h.Watch(context.Background(), watchRequest(t))
		if err != nil || reply.State != "refused" || reply.Code != "watchers_off" || len(fake.sent()) != 1 {
			t.Fatalf("%s: %+v %v %d calls", name, reply, err, len(fake.sent()))
		}
	}
	// benchd's own watchers_off, on the grant or on the certificate.
	for _, c := range []struct{ grant, watch canned }{
		{fromCorpus(t, "grant-response", "watchers off on add"), canned{}},
		{fromCorpus(t, "grant-response", "added"), fromCorpus(t, "watch-response", "watchers off")},
	} {
		h, fake := watchNode(t, benchlaunch.Mode)
		fake.answer(benchworkspace.PathRemoteStatus, fromCorpus(t, "status-response", "labels and watchers"))
		fake.answer(benchworkspace.PathRemoteGrants, c.grant)
		if c.watch.status != 0 {
			fake.answer(benchworkspace.PathRemoteWatch, c.watch)
			// The certificate failed after the grant was added: the grant is removed again.
			fake.answer(benchworkspace.PathRemoteGrants, fromCorpus(t, "grant-response", "removed"))
		}
		if reply, err := h.Watch(context.Background(), watchRequest(t)); err != nil || reply.State != "refused" || reply.Code != "watchers_off" {
			t.Fatalf("benchd watchers_off answered %+v %v", reply, err)
		}
	}
	// A benchd that cannot answer its status is unavailable, not off.
	h, fake := watchNode(t, benchlaunch.Mode)
	fake.answer(benchworkspace.PathRemoteStatus, fromCorpus(t, "status-response", "unavailable"))
	if reply, _ := h.Watch(context.Background(), watchRequest(t)); reply.State != "refused" || reply.Code != "unavailable" {
		t.Fatalf("unavailable status answered %+v", reply)
	}
}

func TestWatchUnknownBenchIsNotFound(t *testing.T) {
	for _, c := range []struct{ grant, watch canned }{
		{fromCorpus(t, "grant-response", "unknown workspace"), canned{}},
		{fromCorpus(t, "grant-response", "added"), fromCorpus(t, "watch-response", "unknown workspace")},
	} {
		h, fake := watchNode(t, benchlaunch.Mode)
		fake.answer(benchworkspace.PathRemoteStatus, fromCorpus(t, "status-response", "labels and watchers"))
		fake.answer(benchworkspace.PathRemoteGrants, c.grant)
		if c.watch.status != 0 {
			fake.answer(benchworkspace.PathRemoteWatch, c.watch)
			// The certificate failed after the grant was added: the grant is removed again.
			fake.answer(benchworkspace.PathRemoteGrants, fromCorpus(t, "grant-response", "removed"))
		}
		if reply, err := h.Watch(context.Background(), watchRequest(t)); err != nil || reply.State != "refused" || reply.Code != "not_found" {
			t.Fatalf("unknown bench answered %+v %v", reply, err)
		}
	}
}

// Every other benchd refusal maps by its code, never by its status.
func TestWatchMapsRefusalCodes(t *testing.T) {
	for _, c := range []struct {
		section, name, want string
	}{
		{"grant-response", "outside the ceiling", ""},
		{"grant-response", "workspace not watchable", ""},
		{"grant-response", "invalid grant", "invalid"},
		{"grant-response", "unavailable", "unavailable"},
		{"watch-response", "no covering grant", ""},
		{"watch-response", "public key refused", "invalid"},
	} {
		reply := fromCorpus(t, c.section, c.name)
		var envelope struct{ Error struct{ Code string } }
		_ = json.Unmarshal(reply.body, &envelope)
		want := c.want
		if want == "" {
			want = envelope.Error.Code // forbidden and conflict pass through
		}
		h, fake := watchNode(t, benchlaunch.Mode)
		fake.answer(benchworkspace.PathRemoteStatus, fromCorpus(t, "status-response", "labels and watchers"))
		if c.section == "grant-response" {
			fake.answer(benchworkspace.PathRemoteGrants, reply)
		} else {
			fake.answer(benchworkspace.PathRemoteGrants, fromCorpus(t, "grant-response", "added"), fromCorpus(t, "grant-response", "removed"))
			fake.answer(benchworkspace.PathRemoteWatch, reply)
		}
		got, err := h.Watch(context.Background(), watchRequest(t))
		if err != nil || got.State != "refused" || got.Code != want || !watchCodes[got.Code] {
			t.Fatalf("%s: %+v %v, want %s", c.name, got, err, want)
		}
	}
}

func TestUnwatchRemovesOnlyListed(t *testing.T) {
	h, fake := watchNode(t, benchlaunch.Mode)
	removed := fromCorpus(t, "grant-response", "removed")
	fake.answer(benchworkspace.PathRemoteGrants, fromCorpus(t, "grant-response", "list of two"), removed, removed)
	reply, err := h.Unwatch(context.Background(), unwatchRequest(t))
	if err != nil || reply.State != "revoked" || reply.Removed != 2 || reply.Code != "" {
		t.Fatalf("unwatch: %+v %v", reply, err)
	}
	calls := fake.sent()
	key := cardBenchKey(unwatchRequest(t).TenantID, unwatchRequest(t).BoardID, unwatchRequest(t).CardID)
	if len(calls) != 3 || calls[0].body["operation"] != "grant_list" || calls[0].body["principal"] != "agentpod:usr_1" || calls[0].body["key"] != key {
		t.Fatalf("list call %+v", calls)
	}
	ids := []any{calls[1].body["grant_id"], calls[2].body["grant_id"]}
	if !reflect.DeepEqual(ids, []any{strings.Repeat("a", 32), "89abcdef0123456789abcdef01234567"}) || calls[1].body["operation"] != "grant_remove" {
		t.Fatalf("removed %v", ids)
	}
	// Nothing listed: absent, and nothing removed.
	h, fake = watchNode(t, benchlaunch.Mode)
	fake.answer(benchworkspace.PathRemoteGrants, fromCorpus(t, "grant-response", "empty list"))
	if reply, err := h.Unwatch(context.Background(), unwatchRequest(t)); err != nil || reply.State != "absent" || reply.Removed != 0 || len(fake.sent()) != 1 {
		t.Fatalf("empty list: %+v %v", reply, err)
	}
	// A refused list or removal is refused by its code, with what was removed before it.
	h, fake = watchNode(t, benchlaunch.Mode)
	unknown := fromCorpus(t, "grant-response", "unknown workspace") // stated on an add; benchd names the operation sent
	unknown.body = []byte(strings.Replace(string(unknown.body), `"grant_add"`, `"grant_list"`, 1))
	fake.answer(benchworkspace.PathRemoteGrants, unknown)
	if reply, _ := h.Unwatch(context.Background(), unwatchRequest(t)); reply.State != "refused" || reply.Code != "not_found" {
		t.Fatalf("unknown bench: %+v", reply)
	}
	h, fake = watchNode(t, benchlaunch.Mode)
	fake.answer(benchworkspace.PathRemoteGrants, fromCorpus(t, "grant-response", "list of two"), removed, fromCorpus(t, "grant-response", "unavailable"))
	if reply, _ := h.Unwatch(context.Background(), unwatchRequest(t)); reply.State != "refused" || reply.Code != "unavailable" || reply.Removed != 1 {
		t.Fatalf("partial removal: %+v", reply)
	}
}

// createBytes is the create request a launch forms from the chosen spec.
func createBytes(t *testing.T, h *Handler, spec benchdispatch.SourceSpec) []byte {
	t.Helper()
	var repos []benchworkspace.Repository
	for _, r := range attemptRepositories(h.registry.Profiles[0], &spec) {
		repos = append(repos, benchworkspace.Repository{Name: r.Name, Repository: r.Repository, Base: r.Base, Branch: "card/" + spec.Identity.CardID})
	}
	raw, err := json.Marshal(benchdispatch.CreateRequest(spec, repos))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := benchworkspace.Parse(raw); err != nil {
		t.Fatal("create request refused", err, string(raw))
	}
	return raw
}

func TestCreateCarriesLabelsWhenAdvertised(t *testing.T) {
	for _, status := range []string{"labels only", "labels and watchers", "an unknown feature"} {
		h, fake := watchNode(t, benchlaunch.Mode)
		fake.answer(benchworkspace.PathRemoteStatus, fromCorpus(t, "status-response", status))
		_, prepare := prepareFixture(t)
		spec, _, err := h.choose(context.Background(), prepare, h.registry.Profiles[0])
		if err != nil || !spec.Create {
			t.Fatal(err)
		}
		var features struct{ Result struct{ Features []string } }
		_ = json.Unmarshal(fromCorpus(t, "status-response", status).body, &features)
		labelled := strings.Contains(strings.Join(features.Result.Features, ","), "labels")
		want := map[string]string{"board": prepare.Identity.BoardID, "card": prepare.Identity.CardID}
		if !labelled {
			want = nil
		}
		if !reflect.DeepEqual(spec.Labels, want) {
			t.Fatalf("%s: spec labels %v", status, spec.Labels)
		}
		var body struct{ Labels map[string]string }
		_ = json.Unmarshal(createBytes(t, h, spec), &body)
		if !reflect.DeepEqual(body.Labels, want) {
			t.Fatalf("%s: create labels %v", status, body.Labels)
		}
		if labelled && !strings.Contains(string(createBytes(t, h, spec)), `"labels":{"board":"brd_ABC123","card":"card_ABC123"}`) {
			t.Fatal("create bytes lack the labels", string(createBytes(t, h, spec)))
		}
	}
}

func TestCreateWithoutLabelsWhenNotAdvertised(t *testing.T) {
	m2 := canned{200, []byte(`{"version":"superbench.remote.v1","operation":"remote_status","ok":true,"result":{"address":"10.0.0.5:2222","remote":[],"certificates":[],"sessions":[]}}`)}
	for name, status := range map[string]canned{
		"404": {404, []byte(`{"error":"not found"}`)}, "no labels": fromCorpus(t, "status-response", "no features"),
		"m2": m2, "unavailable": fromCorpus(t, "status-response", "unavailable"), "malformed": {200, []byte(`{"ok":true}`)},
	} {
		h, fake := watchNode(t, benchlaunch.Mode)
		fake.answer(benchworkspace.PathRemoteStatus, status)
		_, prepare := prepareFixture(t)
		spec, _, err := h.choose(context.Background(), prepare, h.registry.Profiles[0])
		if err != nil || !spec.Create || spec.Labels != nil {
			t.Fatalf("%s: %v labels %v", name, err, spec.Labels)
		}
		if raw, _ := json.Marshal(spec); strings.Contains(string(raw), "labels") {
			t.Fatalf("%s: the journaled spec changed: %s", name, raw)
		}
		// The bytes are M2's: the same request formed without the field at all.
		var repos []benchworkspace.Repository
		for _, r := range attemptRepositories(h.registry.Profiles[0], &spec) {
			repos = append(repos, benchworkspace.Repository{Name: r.Name, Repository: r.Repository, Base: r.Base, Branch: "card/" + spec.Identity.CardID})
		}
		yes := true
		m2Bytes, _ := json.Marshal(benchworkspace.Request{Version: benchworkspace.Version, Operation: "create", Key: spec.BenchKey, Repositories: repos,
			CheckpointRepository: spec.CheckpointRepository, Initialize: &yes, RequestID: spec.CreateRequestID})
		if got := createBytes(t, h, spec); string(got) != string(m2Bytes) || strings.Contains(string(got), "labels") {
			t.Fatalf("%s: create bytes %s, want %s", name, got, m2Bytes)
		}
	}
}

func TestLabelsProbeCached(t *testing.T) {
	h, fake := watchNode(t, benchlaunch.Mode)
	now := watchNow
	h.now = func() time.Time { return now }
	fake.answer(benchworkspace.PathRemoteStatus, fromCorpus(t, "status-response", "labels only"))
	_, prepare := prepareFixture(t)
	for i := 0; i < 2; i++ {
		spec, _, err := h.choose(context.Background(), prepare, h.registry.Profiles[0])
		if err != nil || spec.Labels == nil {
			t.Fatal("prepare", i, err)
		}
		now = now.Add(4 * time.Minute)
	}
	if n := fake.count(benchworkspace.PathRemoteStatus); n != 1 {
		t.Fatalf("two prepares within 10 minutes sent %d status calls", n)
	}
	// Past ten minutes it asks again.
	now = watchNow.Add(10 * time.Minute)
	fake.answer(benchworkspace.PathRemoteStatus, fromCorpus(t, "status-response", "no features"))
	if spec, _, _ := h.choose(context.Background(), prepare, h.registry.Profiles[0]); spec.Labels != nil || fake.count(benchworkspace.PathRemoteStatus) != 2 {
		t.Fatal("the probe was not refreshed after its TTL")
	}
	// An error is never cached: the next prepare asks again and sees labels.
	h, fake = watchNode(t, benchlaunch.Mode)
	fake.answer(benchworkspace.PathRemoteStatus, fromCorpus(t, "status-response", "unavailable"), fromCorpus(t, "status-response", "labels only"))
	first, _, _ := h.choose(context.Background(), prepare, h.registry.Profiles[0])
	second, _, _ := h.choose(context.Background(), prepare, h.registry.Profiles[0])
	if first.Labels != nil || second.Labels == nil || fake.count(benchworkspace.PathRemoteStatus) != 2 {
		t.Fatal("an error result was cached", first.Labels, second.Labels)
	}
	// A prepare that does not create never asks.
	if h.labelsSupported(context.Background()) != true || fake.count(benchworkspace.PathRemoteStatus) != 2 {
		t.Fatal("a fresh cached answer was not used")
	}
}

// One fixture, read by this test and by the contract's bench-watch.test.ts:
// every valid body decodes here and there, every invalid one is refused by both.
func TestWatchFixtureParity(t *testing.T) {
	raw, err := os.ReadFile("../../../../packages/contract/src/fixtures/bench-watch.json")
	if err != nil {
		t.Fatal(err)
	}
	type item struct {
		Name, Verb string
		Params     json.RawMessage
		Body       json.RawMessage
	}
	var fixture struct {
		Requests struct{ Valid, Invalid []item }
		Replies  struct{ Valid []item }
	}
	if err := json.Unmarshal(raw, &fixture); err != nil || len(fixture.Requests.Valid) == 0 || len(fixture.Requests.Invalid) == 0 || len(fixture.Replies.Valid) == 0 {
		t.Fatal("fixture", err)
	}
	parse := func(c item) (any, bool) {
		switch c.Verb {
		case VerbWatch:
			return ParseWatchRequest(c.Params)
		case VerbUnwatch:
			return ParseUnwatchRequest(c.Params)
		}
		t.Fatal("unknown verb", c.Verb)
		return nil, false
	}
	for _, c := range fixture.Requests.Valid {
		got, ok := parse(c)
		if !ok {
			t.Fatalf("%s refused", c.Name)
		}
		back, _ := json.Marshal(got)
		if !jsonEqual(back, c.Params) {
			t.Fatalf("%s did not round-trip: %s", c.Name, back)
		}
	}
	for _, c := range fixture.Requests.Invalid {
		if _, ok := parse(c); ok {
			t.Fatalf("%s accepted", c.Name)
		}
	}
	for _, c := range fixture.Replies.Valid {
		var into any = &WatchReply{}
		if c.Verb == VerbUnwatch {
			into = &UnwatchReply{}
		}
		d := json.NewDecoder(strings.NewReader(string(c.Body)))
		d.DisallowUnknownFields()
		if err := d.Decode(into); err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		back, _ := json.Marshal(into)
		if !jsonEqual(back, c.Body) {
			t.Fatalf("%s: the node would send %s", c.Name, back)
		}
	}
}

func jsonEqual(a, b []byte) bool {
	var x, y any
	return json.Unmarshal(a, &x) == nil && json.Unmarshal(b, &y) == nil && reflect.DeepEqual(x, y)
}

// An M2 benchd answers a grant or watch route with its unknown-endpoint
// reply: the bench host cannot relay watching, so the verb is unsupported.
func TestWatchM2RouteIsUnsupported(t *testing.T) {
	m2 := canned{404, []byte(`{"version":"superbench.remote.v1","operation":"","ok":false,"error":{"code":"not_found","message":"unknown endpoint"}}`)}
	for _, onWatch := range []bool{false, true} {
		h, fake := watchNode(t, benchlaunch.Mode)
		fake.answer(benchworkspace.PathRemoteStatus, fromCorpus(t, "status-response", "labels and watchers"))
		if onWatch {
			fake.answer(benchworkspace.PathRemoteGrants, fromCorpus(t, "grant-response", "added"), fromCorpus(t, "grant-response", "removed"))
			fake.answer(benchworkspace.PathRemoteWatch, m2)
		} else {
			fake.answer(benchworkspace.PathRemoteGrants, m2)
		}
		if reply, err := h.Watch(context.Background(), watchRequest(t)); err != nil || reply.State != "refused" || reply.Code != "unsupported" {
			t.Fatalf("m2 route (watch %v): %+v %v", onWatch, reply, err)
		}
	}
	h, fake := watchNode(t, benchlaunch.Mode)
	fake.answer(benchworkspace.PathRemoteGrants, m2)
	if reply, err := h.Unwatch(context.Background(), unwatchRequest(t)); err != nil || reply.State != "refused" || reply.Code != "unsupported" {
		t.Fatalf("m2 route unwatch: %+v %v", reply, err)
	}
}

// A grant added for a certificate that then fails is removed again, best-effort: benchd's
// grant_add always inserts a new row, so removing it never touches an older grant.
func TestWatchRemovesItsGrantWhenTheCertificateFails(t *testing.T) {
	rsa := "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQCfixture person@laptop"
	unavailable := canned{503, []byte(`{"version":"superbench.remote.v1","operation":"watcher_certificate","ok":false,"error":{"code":"unavailable","message":"x"}}`)}
	for _, c := range []struct {
		name, pub string
		watch     canned
		code      string
	}{
		// The node accepts any printable public key; benchd's authority refuses an RSA one.
		{"ssh-rsa refused", rsa, fromCorpus(t, "watch-response", "public key refused"), "invalid"},
		{"certificate not issued", watchKey, fromCorpus(t, "watch-response", "certificate not issued"), ""},
		{"benchd unavailable", watchKey, unavailable, "unavailable"},
	} {
		h, fake := watchNode(t, benchlaunch.Mode)
		fake.answer(benchworkspace.PathRemoteStatus, fromCorpus(t, "status-response", "labels and watchers"))
		fake.answer(benchworkspace.PathRemoteGrants, fromCorpus(t, "grant-response", "added"), fromCorpus(t, "grant-response", "removed"))
		fake.answer(benchworkspace.PathRemoteWatch, c.watch)
		req := watchRequest(t)
		req.PublicKey = c.pub
		reply, err := h.Watch(context.Background(), req)
		if err != nil || reply.State != "refused" || reply.Credential != nil || c.code != "" && reply.Code != c.code {
			t.Fatalf("%s: %+v %v", c.name, reply, err)
		}
		calls := fake.sent()
		if len(calls) != 4 || calls[2].path != benchworkspace.PathRemoteWatch || calls[3].path != benchworkspace.PathRemoteGrants ||
			calls[3].body["operation"] != "grant_remove" || calls[3].body["grant_id"] != "89abcdef0123456789abcdef01234567" {
			t.Fatalf("%s: the added grant was not removed: %+v", c.name, calls)
		}
	}
	// A grant benchd refused to add is never removed.
	h, fake := watchNode(t, benchlaunch.Mode)
	fake.answer(benchworkspace.PathRemoteStatus, fromCorpus(t, "status-response", "labels and watchers"))
	fake.answer(benchworkspace.PathRemoteGrants, fromCorpus(t, "grant-response", "outside the ceiling"))
	if reply, _ := h.Watch(context.Background(), watchRequest(t)); reply.State != "refused" || len(fake.sent()) != 2 {
		t.Fatalf("refused grant: %+v, %d calls", reply, len(fake.sent()))
	}
}

// A grant that disappears between the list and its removal (it expired, or another unwatch won
// the race) is already what unwatch wanted: it counts as removed, not as a refusal.
func TestUnwatchTreatsAGoneGrantAsRemoved(t *testing.T) {
	h, fake := watchNode(t, benchlaunch.Mode)
	fake.answer(benchworkspace.PathRemoteGrants, fromCorpus(t, "grant-response", "list of two"),
		fromCorpus(t, "grant-response", "unknown grant"), fromCorpus(t, "grant-response", "removed"))
	reply, err := h.Unwatch(context.Background(), unwatchRequest(t))
	if err != nil || reply.State != "revoked" || reply.Removed != 2 || len(fake.sent()) != 3 {
		t.Fatalf("raced removal: %+v %v", reply, err)
	}
}
