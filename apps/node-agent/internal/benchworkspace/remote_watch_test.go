package benchworkspace

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

type watchSet struct {
	Valid   map[string]json.RawMessage
	Invalid []remoteNamed
}

type watchCorpus struct {
	GrantRequest   watchSet `json:"grant-request"`
	GrantResponse  watchSet `json:"grant-response"`
	WatchRequest   watchSet `json:"watch-request"`
	WatchResponse  watchSet `json:"watch-response"`
	StatusResponse watchSet `json:"status-response"`
}

func loadWatchCorpus(t *testing.T) watchCorpus {
	t.Helper()
	var c watchCorpus
	load(t, "remote-watch.json", &c)
	for _, s := range []watchSet{c.GrantRequest, c.GrantResponse, c.WatchRequest, c.WatchResponse, c.StatusResponse} {
		if len(s.Valid) == 0 || len(s.Invalid) == 0 {
			t.Fatal("incomplete remote watch corpus")
		}
	}
	return c
}

// watchStatusFor is the HTTP status the contract pairs with a reply.
func watchStatusFor(t *testing.T, raw []byte) int {
	t.Helper()
	var r struct {
		OK    bool
		Error struct{ Code string }
	}
	if err := json.Unmarshal(raw, &r); err != nil {
		t.Fatal(err)
	}
	if r.OK {
		return 200
	}
	if s, ok := map[string]int{"workspace_not_found": 404, "watchers_off": 404}[r.Error.Code]; ok {
		return s
	}
	if s := statusFor(t, raw); s != 0 {
		return s
	}
	return 400
}

// The node does not read remote_status sessions (they are decoded leniently,
// by not decoding them), so these cases about a session row parse: M4 adds
// write grants, so a writer session may name a grant and a principal.
var statusToleratedInvalid = map[string]bool{
	"session access admin": true, "session without access": true, "session without grant_id": true,
	"session without principal": true, "watcher session with a 31-hex grant": true,
	"session with an uppercase grant_id": true, "session with a principal with a space": true,
}

func sentGrantOp(raw []byte) string {
	var r struct{ Operation string }
	_ = json.Unmarshal(raw, &r)
	switch r.Operation {
	case grantAddOp, grantRemoveOp, grantListOp:
		return r.Operation
	}
	return grantAddOp
}

func refusedOrDecoded(t *testing.T, err error) bool {
	t.Helper()
	var f *Failure
	if errors.As(err, &f) {
		if f.Code == "" || f.Uncertain {
			t.Fatal("refusal lost its code")
		}
		return false
	}
	if err != nil {
		t.Fatal(err)
	}
	return true
}

func mustInvalid(t *testing.T, err error) {
	t.Helper()
	var f *Failure
	if errors.As(err, &f) || !errors.Is(err, ErrInvalid) {
		t.Fatal("invalid reply accepted or misclassified", err)
	}
}

func TestRemoteWatchCorpus(t *testing.T) {
	c := loadWatchCorpus(t)
	grantSchema := remoteSchema(t, "remote-grant-response.v1.json")
	watchSchema := remoteSchema(t, "remote-watch-response.v1.json")
	statusSchema := remoteSchema(t, "remote-status-response.v1.json")
	decoded := 0
	for name, body := range c.GrantResponse.Valid {
		t.Run("grant/valid/"+name, func(t *testing.T) {
			if !schemaAccepts(t, grantSchema, body) {
				t.Fatal("fixture is not valid against its schema")
			}
			grants, err := ParseRemoteGrantResponse(body, watchStatusFor(t, body), sentGrantOp(body))
			if refusedOrDecoded(t, err) {
				decoded++
				for _, g := range grants {
					if g.GrantID == "" || g.CreatedAt.IsZero() || g.CreatedAt.Location() != time.UTC {
						t.Fatal("grant incomplete", g)
					}
				}
			}
		})
	}
	for _, in := range c.GrantResponse.Invalid {
		t.Run("grant/invalid/"+in.Name, func(t *testing.T) {
			_, err := ParseRemoteGrantResponse(in.Body, watchStatusFor(t, in.Body), sentGrantOp(in.Body))
			mustInvalid(t, err)
		})
	}
	for name, body := range c.WatchResponse.Valid {
		t.Run("watch/valid/"+name, func(t *testing.T) {
			if !schemaAccepts(t, watchSchema, body) {
				t.Fatal("fixture is not valid against its schema")
			}
			cred, err := ParseWatcherCertificateResponse(body, watchStatusFor(t, body))
			if refusedOrDecoded(t, err) {
				decoded++
				if cred.GrantID == "" || cred.Principal == "" || cred.ValidBefore.IsZero() || cred.WorkingDirectory == "" {
					t.Fatal("credential incomplete", cred)
				}
			}
		})
	}
	for _, in := range c.WatchResponse.Invalid {
		t.Run("watch/invalid/"+in.Name, func(t *testing.T) {
			_, err := ParseWatcherCertificateResponse(in.Body, watchStatusFor(t, in.Body))
			mustInvalid(t, err)
		})
	}
	for name, body := range c.StatusResponse.Valid {
		t.Run("status/valid/"+name, func(t *testing.T) {
			if !schemaAccepts(t, statusSchema, body) {
				t.Fatal("fixture is not valid against its schema")
			}
			if _, err := ParseRemoteFeatures(body, watchStatusFor(t, body)); refusedOrDecoded(t, err) {
				decoded++
			}
		})
	}
	for _, in := range c.StatusResponse.Invalid {
		t.Run("status/invalid/"+in.Name, func(t *testing.T) {
			_, err := ParseRemoteFeatures(in.Body, watchStatusFor(t, in.Body))
			if strings.Contains(in.Name, "session") != statusToleratedInvalid[in.Name] {
				t.Fatal("tolerated session cases are out of date")
			}
			if statusToleratedInvalid[in.Name] {
				if err != nil {
					t.Fatal("session row refused", err)
				}
				return
			}
			// An M2 benchd lists no features: the absent key reads as none.
			if in.Name == "missing features" || in.Name == "empty result" {
				if f, err := ParseRemoteFeatures(in.Body, 200); err != nil || f != nil {
					t.Fatal("absent features are not none", f, err)
				}
				return
			}
			mustInvalid(t, err)
		})
	}
	if decoded < 15 {
		t.Fatal("too few decoded fixtures", decoded)
	}
}

func TestRemoteWatchRefusesStatusMismatch(t *testing.T) {
	c := loadWatchCorpus(t)
	if _, err := ParseWatcherCertificateResponse(c.WatchResponse.Valid["issued"], 403); !errors.Is(err, ErrInvalid) {
		t.Fatal("ok reply accepted on a 403")
	}
	if _, err := ParseWatcherCertificateResponse(c.WatchResponse.Valid["watchers off"], 409); !errors.Is(err, ErrInvalid) {
		t.Fatal("watchers_off accepted on a 409")
	}
	for _, status := range []int{405, 413, 415} {
		_, err := ParseRemoteGrantResponse(c.GrantResponse.Valid["405 on a wrong method"], status, grantListOp)
		var f *Failure
		if !errors.As(err, &f) || f.Code != "invalid_request" {
			t.Fatal("transport refusal misread", status, err)
		}
	}
	// A credential-route code never appears on the status route.
	conflict := []byte(`{"version":"superbench.remote.v1","operation":"remote_status","ok":false,"error":{"code":"conflict","message":"x"}}`)
	if _, err := ParseRemoteFeatures(conflict, 409); !errors.Is(err, ErrInvalid) {
		t.Fatal("conflict accepted on remote status")
	}
}

func jsonEqual(t *testing.T, a, b []byte) bool {
	t.Helper()
	var x, y any
	if json.Unmarshal(a, &x) != nil || json.Unmarshal(b, &y) != nil {
		t.Fatal("not JSON")
	}
	return reflect.DeepEqual(x, y)
}

type watchFields struct {
	Operation, Principal, Key, Scope string
	ExpiresAt                        string `json:"expires_at"`
	GrantID                          string `json:"grant_id"`
	PublicKey                        string `json:"public_key"`
}

// formed builds the bytes the client would send for a fixture's fields, or
// reports that the client has no way to form that request.
func formed(t *testing.T, raw []byte) ([]byte, bool) {
	t.Helper()
	var f watchFields
	_ = json.Unmarshal(raw, &f)
	var expires time.Time
	if f.ExpiresAt != "" {
		var err error
		if expires, err = time.Parse(time.RFC3339Nano, f.ExpiresAt); err != nil {
			return nil, false
		}
	}
	var body []byte
	var err error
	switch f.Operation {
	case grantAddOp:
		if f.Scope != "" {
			return nil, false // the node grants by workspace key only
		}
		body, err = grantAddBody(f.Principal, f.Key, expires)
	case grantRemoveOp:
		body, err = grantRemoveBody(f.GrantID)
	case grantListOp:
		body, err = grantListBody(f.Principal, f.Key)
	case remoteWatchOp:
		body, err = watchBody(f.Key, f.Principal, f.PublicKey)
	default:
		return nil, false
	}
	return body, err == nil
}

func TestRemoteWatchRequestBytesMatchSchema(t *testing.T) {
	c := loadWatchCorpus(t)
	for _, set := range []struct {
		schema string
		cases  watchSet
	}{{"remote-grant-request.v1.json", c.GrantRequest}, {"remote-watch-request.v1.json", c.WatchRequest}} {
		schema := remoteSchema(t, set.schema)
		formedValid := 0
		for name, body := range set.cases.Valid {
			raw, ok := formed(t, body)
			if !ok {
				if strings.Contains(string(body), `"scope"`) {
					continue
				}
				t.Fatal("valid request not formed", name)
			}
			formedValid++
			if !schemaAccepts(t, schema, raw) || !jsonEqual(t, raw, body) || len(raw) > MaxRemoteBody {
				t.Fatal("request bytes differ from the fixture or fail the schema", name, string(raw))
			}
		}
		if formedValid < 5 {
			t.Fatal("too few valid requests formed", set.schema, formedValid)
		}
		for _, in := range set.cases.Invalid {
			if schemaAccepts(t, schema, in.Body) {
				t.Fatal("schema accepts invalid fixture", in.Name)
			}
			// Whatever the caller passes, a request the schema refuses is never formed.
			if raw, ok := formed(t, in.Body); ok && !schemaAccepts(t, schema, raw) {
				t.Fatal("formed a request the schema refuses", in.Name, string(raw))
			}
		}
	}
	if _, err := grantAddBody("agentpod:usr_1", "card-1", time.Date(10000, 1, 1, 0, 0, 0, 0, time.UTC)); !errors.Is(err, ErrInvalid) {
		t.Fatal("a five-digit year was formed")
	}
}

// m2Create and m2Recover are the bytes the M2 node sent for the
// create-two-members and recover-exact-seal-allowlist corpus cases.
const (
	m2Create  = `{"version":"superbench.v2","operation":"create","key":"workspace_example","repositories":[{"name":"alpha","repository":"https://example.invalid/alpha.git"},{"name":"beta","repository":"git@example.invalid:team/beta.git","branch":"task/example","base":"trunk"}],"checkpoint_repository":"alpha","request_id":"create-example","initialize":true}`
	m2Recover = `{"version":"superbench.v2","operation":"recover","key":"new_workspace","repositories":[{"name":"alpha","repository":"https://example.invalid/alpha.git"},{"name":"beta","repository":"git@example.invalid:team/beta.git","branch":"recovery/example"}],"source":{"repository":"https://example.invalid/alpha.git","bench_id":"11111111111111111111111111111111","commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","manifest_sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"},"request_id":"recover-example","initialize":true}`
)

func operationSchema(t *testing.T) *jsonschema.Schema {
	t.Helper()
	raw, err := os.ReadFile("testdata/operation.v2.json")
	if err != nil {
		t.Fatal(err)
	}
	// ECMA 262 spellings Go's regexp lacks: the end-of-input lookahead is \z, and \uXXXX is \x{XXXX}.
	raw = bytes.ReplaceAll(raw, []byte(`(?![\\s\\S])`), []byte(`\\z`))
	raw = regexp.MustCompile(`\\u([0-9a-fA-F]{4})`).ReplaceAll(raw, []byte(`\x{$1}`))
	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	if err = c.AddResource("operation.json", doc); err != nil {
		t.Fatal(err)
	}
	s, err := c.Compile("operation.json")
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestCreateLabelsBytesMatchSchema(t *testing.T) {
	schema := operationSchema(t)
	labels := map[string]string{"board": "brd_x1", "card": "card_ABC123"}
	for _, golden := range []string{m2Create, m2Recover} {
		r, err := Parse([]byte(golden))
		if err != nil {
			t.Fatal(err)
		}
		raw, err := json.Marshal(r)
		if err != nil || string(raw) != golden || !schemaAccepts(t, schema, raw) {
			t.Fatal("unlabelled bytes changed from M2", string(raw))
		}
		r.Labels = labels
		raw, err = json.Marshal(r)
		if err != nil || !schemaAccepts(t, schema, raw) {
			t.Fatal("labelled bytes fail the schema", string(raw))
		}
		back, err := Parse(raw)
		if err != nil || !reflect.DeepEqual(back.Labels, labels) {
			t.Fatal("labels lost", err)
		}
	}
	// The client refuses what the schema refuses, before anything is sent.
	r, _ := Parse([]byte(m2Create))
	r.Labels = map[string]string{}
	if raw, _ := json.Marshal(r); string(raw) != m2Create {
		t.Fatal("an empty label map changed the bytes")
	}
	for _, bad := range []map[string]string{{"Board": "x"}, {"board": "x y"}, {"board": ""},
		{"a": "1", "b": "1", "c": "1", "d": "1", "e": "1", "f": "1", "g": "1", "h": "1", "i": "1"}} {
		r.Labels = bad
		raw, _ := json.Marshal(r)
		if _, err := Parse(raw); err == nil || schemaAccepts(t, schema, raw) {
			t.Fatal("bad labels accepted", bad)
		}
	}
	status := []byte(`{"version":"superbench.v2","operation":"status","key":"k","labels":{"board":"x"}}`)
	if _, err := Parse(status); err == nil {
		t.Fatal("labels accepted on status")
	}
}

func watchServer(t *testing.T, path string, replies ...func(w http.ResponseWriter, sent []byte)) (*Client, *atomic.Int32) {
	t.Helper()
	var calls atomic.Int32
	socket := socketServer(t, func(w http.ResponseWriter, r *http.Request) {
		n := int(calls.Add(1))
		sent, _ := io.ReadAll(r.Body)
		if r.URL.Path != path || r.Method != "POST" || r.Header.Get("Content-Type") != "application/json" || n > len(replies) {
			t.Error("unexpected request", r.URL.Path, n)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		replies[n-1](w, sent)
	})
	client, err := NewClient(socket, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.Close)
	return client, &calls
}

func answer(status int, body []byte) func(http.ResponseWriter, []byte) {
	return func(w http.ResponseWriter, _ []byte) {
		w.WriteHeader(status)
		_, _ = w.Write(body)
	}
}

func TestRemoteFeaturesNotFoundIsNone(t *testing.T) {
	notFound := []byte(`{"version":"superbench.v2","operation":"","ok":false,"error":{"code":"not_found","message":"unknown endpoint"}}`)
	client, calls := watchServer(t, PathRemoteStatus, func(w http.ResponseWriter, sent []byte) {
		if string(sent) != `{"operation":"remote_status","version":"superbench.remote.v1"}` {
			t.Error("status request named a key or changed", string(sent))
		}
		answer(404, notFound)(w, sent)
	})
	features, err := client.RemoteFeatures(t.Context())
	if err != nil || features != nil || calls.Load() != 1 {
		t.Fatal("404 is not none", features, err)
	}
}

func TestRemoteFeaturesKeepsUnknown(t *testing.T) {
	body := []byte(`{"version":"superbench.remote.v1","operation":"remote_status","ok":true,"result":{"address":"10.0.0.5:2222","remote":[],"certificates":[],"sessions":[{"id":1,"access":"read","grant_id":"89abcdef0123456789abcdef01234567","principal":"agentpod:usr_1","added":true},{"id":2,"access":"write","grant_id":"89abcdef0123456789abcdef01234567","principal":"agentpod:usr_1"},{"id":3,"access":"later"}],"features":["keys","labels"]}}`)
	client, _ := watchServer(t, PathRemoteStatus, answer(200, body))
	features, err := client.RemoteFeatures(t.Context())
	if err != nil || !reflect.DeepEqual(features, []string{"keys", "labels"}) || !slices.Contains(features, "labels") {
		t.Fatal("features not kept", features, err)
	}
}

func TestWatchRefusalCodesDistinct(t *testing.T) {
	c := loadWatchCorpus(t)
	off, missing := c.WatchResponse.Valid["watchers off"], c.WatchResponse.Valid["unknown workspace"]
	client, _ := watchServer(t, PathRemoteWatch, answer(404, off), answer(404, missing))
	for _, want := range []string{"watchers_off", "workspace_not_found"} {
		_, err := client.WatcherCertificate(t.Context(), "card-1", "agentpod:usr_1", remoteTestKey)
		var f *Failure
		if !errors.As(err, &f) || f.Code != want || f.Uncertain {
			t.Fatal("want", want, err)
		}
	}
	grants, _ := watchServer(t, PathRemoteGrants, answer(404, c.GrantResponse.Valid["watchers off on add"]), answer(404, c.GrantResponse.Valid["unknown workspace"]))
	for _, want := range []string{"watchers_off", "workspace_not_found"} {
		_, err := grants.RemoteGrantAdd(t.Context(), "agentpod:usr_1", "card-1", time.Time{})
		var f *Failure
		if !errors.As(err, &f) || f.Code != want {
			t.Fatal("want", want, err)
		}
	}
}

func TestGrantAddSendsWholeSecondUTC(t *testing.T) {
	c := loadWatchCorpus(t)
	schema := remoteSchema(t, "remote-grant-request.v1.json")
	client, _ := watchServer(t, PathRemoteGrants, func(w http.ResponseWriter, sent []byte) {
		want := `{"expires_at":"2026-11-29T20:00:00Z","key":"card-1","operation":"grant_add","principal":"agentpod:usr_1","version":"superbench.remote.v1"}`
		if string(sent) != want || !schemaAccepts(t, schema, sent) {
			t.Error("grant_add body", string(sent))
		}
		answer(200, c.GrantResponse.Valid["added with an expiry by a coordinator for a label"])(w, sent)
	})
	expires := time.Date(2026, 11, 29, 21, 0, 0, 987654321, time.FixedZone("plus-one", 3600))
	g, err := client.RemoteGrantAdd(t.Context(), "agentpod:usr_1", "card-1", expires)
	if err != nil || g.GrantID != "89abcdef0123456789abcdef01234567" || g.CreatedBy != "coordinator:hub" ||
		!g.ExpiresAt.Equal(time.Date(2026, 11, 29, 20, 0, 0, 0, time.UTC)) || g.ExpiresAt.Location() != time.UTC {
		t.Fatal("grant not decoded", g, err)
	}
}

func TestGrantListAndRemoveOverSocket(t *testing.T) {
	c := loadWatchCorpus(t)
	client, calls := watchServer(t, PathRemoteGrants,
		func(w http.ResponseWriter, sent []byte) {
			if string(sent) != `{"key":"card-1","operation":"grant_list","principal":"agentpod:usr_1","version":"superbench.remote.v1"}` {
				t.Error("grant_list body", string(sent))
			}
			answer(200, c.GrantResponse.Valid["list of two"])(w, sent)
		},
		func(w http.ResponseWriter, sent []byte) {
			if string(sent) != `{"grant_id":"89abcdef0123456789abcdef01234567","operation":"grant_remove","version":"superbench.remote.v1"}` {
				t.Error("grant_remove body", string(sent))
			}
			answer(200, c.GrantResponse.Valid["removed"])(w, sent)
		},
		answer(404, c.GrantResponse.Valid["unknown grant"]))
	grants, err := client.RemoteGrantList(t.Context(), "agentpod:usr_1", "card-1")
	if err != nil || len(grants) != 2 {
		t.Fatal("list not decoded", grants, err)
	}
	const removed = "89abcdef0123456789abcdef01234567"
	if err = client.RemoteGrantRemove(t.Context(), removed); err != nil {
		t.Fatal(err)
	}
	var f *Failure
	if err = client.RemoteGrantRemove(t.Context(), removed); !errors.As(err, &f) || f.Code != "not_found" {
		t.Fatal("want not_found", err)
	}
	for _, bad := range []error{
		client.RemoteGrantRemove(t.Context(), "89ABCDEF0123456789ABCDEF01234567"),
		func() error { _, e := client.RemoteGrantList(t.Context(), "a b", ""); return e }(),
		func() error {
			_, e := client.RemoteGrantAdd(t.Context(), "agentpod:usr_1", "card/1", time.Time{})
			return e
		}(),
	} {
		if !errors.Is(bad, ErrInvalid) {
			t.Fatal("invalid request not refused", bad)
		}
	}
	if calls.Load() != 3 {
		t.Fatal("invalid request reached the socket", calls.Load())
	}
}

func TestWatcherCertificateOverSocket(t *testing.T) {
	c := loadWatchCorpus(t)
	want, err := watchBody("card-1", "agentpod:usr_1", remoteTestKey)
	if err != nil {
		t.Fatal(err)
	}
	check := func(w http.ResponseWriter, sent []byte, status int, body []byte) {
		if !bytes.Equal(sent, want) {
			t.Error("watch body", string(sent))
		}
		answer(status, body)(w, sent)
	}
	client, calls := watchServer(t, PathRemoteWatch,
		func(w http.ResponseWriter, sent []byte) { check(w, sent, 200, c.WatchResponse.Valid["issued"]) },
		func(w http.ResponseWriter, sent []byte) {
			check(w, sent, 403, c.WatchResponse.Valid["no covering grant"])
		})
	cred, err := client.WatcherCertificate(t.Context(), "card-1", "agentpod:usr_1", remoteTestKey)
	if err != nil || cred.GrantID != "89abcdef0123456789abcdef01234567" || cred.Principal != "agentpod:usr_1" ||
		cred.User != "b-0123456789abcdef0123456789abcdef" || cred.WorkingDirectory != "/bounded/benches/card-1" ||
		!cred.ValidBefore.Equal(time.Date(2026, 11, 29, 12, 15, 0, 0, time.UTC)) ||
		!cred.GrantExpiresAt.Equal(time.Date(2026, 11, 29, 20, 0, 0, 0, time.UTC)) {
		t.Fatal("credential not decoded", cred, err)
	}
	_, err = client.WatcherCertificate(t.Context(), "card-1", "agentpod:usr_1", remoteTestKey)
	var f *Failure
	if !errors.As(err, &f) || f.Code != "forbidden" {
		t.Fatal("want forbidden", err)
	}
	ecdsa := "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEXAMPLEFIXTUREKEYBYTESNOTAREALKEY="
	if _, err = watchBody("card-1", "agentpod:usr_1", ecdsa); err != nil {
		t.Fatal("ecdsa key refused", err)
	}
	if _, err = client.WatcherCertificate(t.Context(), "card-1", "agentpod:usr_1", remoteTestKey+"\n"); !errors.Is(err, ErrInvalid) || calls.Load() != 2 {
		t.Fatal("invalid request reached the socket", err)
	}
}

// m2UnknownEndpoint is the reply an M2 benchd (v0.0.3) sends for a remote path
// it does not serve: 404, operation "", not_found.
const m2UnknownEndpoint = `{"version":"superbench.remote.v1","operation":"","ok":false,"error":{"code":"not_found","message":"unknown endpoint"}}`

func TestM2UnknownEndpointIsRouteUnavailable(t *testing.T) {
	m2 := []byte(m2UnknownEndpoint)
	for _, sent := range []string{grantAddOp, grantRemoveOp, grantListOp} {
		if _, err := ParseRemoteGrantResponse(m2, 404, sent); !errors.Is(err, ErrRemoteRouteUnavailable) {
			t.Fatal("M2 unknown endpoint misread on", sent, err)
		}
	}
	if _, err := ParseWatcherCertificateResponse(m2, 404); !errors.Is(err, ErrRemoteRouteUnavailable) {
		t.Fatal("M2 unknown endpoint misread on watch", err)
	}
	client, _ := watchServer(t, PathRemoteGrants, answer(404, m2))
	err := client.RemoteGrantRemove(t.Context(), "89abcdef0123456789abcdef01234567")
	var f *Failure
	if !errors.Is(err, ErrRemoteRouteUnavailable) || errors.As(err, &f) {
		t.Fatal("an M2 benchd's reply read as a removal or a refusal", err)
	}
	// A blank operation is benchd's only for the refusals made before it knows the operation.
	for code, status := range map[string]int{"invalid_request": 400, "watchers_off": 404, "forbidden": 403} {
		raw := []byte(`{"version":"superbench.remote.v1","operation":"","ok":false,"error":{"code":"` + code + `","message":"x"}}`)
		if _, err := ParseRemoteGrantResponse(raw, status, grantRemoveOp); !errors.As(err, &f) || f.Code != code {
			t.Fatal("blank refusal lost", code, err)
		}
	}
	for code, status := range map[string]int{"workspace_not_found": 404, "conflict": 409, "unavailable": 503} {
		raw := []byte(`{"version":"superbench.remote.v1","operation":"","ok":false,"error":{"code":"` + code + `","message":"x"}}`)
		if _, err := ParseRemoteGrantResponse(raw, status, grantAddOp); !errors.Is(err, ErrInvalid) {
			t.Fatal("blank operation accepted with", code, err)
		}
	}
}

func TestRemoteFeaturesAbsentNullMalformed(t *testing.T) {
	head := `{"version":"superbench.remote.v1","operation":"remote_status","ok":true,"result":{"address":"10.0.0.5:2222","remote":[],"certificates":[],"sessions":[]`
	if f, err := ParseRemoteFeatures([]byte(head+`}}`), 200); err != nil || f != nil {
		t.Fatal("absent features (an M2 benchd) are not none", f, err)
	}
	for _, bad := range []string{`,"features":null}}`, `,"features":"labels"}}`, `,"features":["Labels"]}}`, `,"features":[1]}}`} {
		if _, err := ParseRemoteFeatures([]byte(head+bad), 200); !errors.Is(err, ErrInvalid) {
			t.Fatal("malformed features accepted", bad, err)
		}
	}
	client, _ := watchServer(t, PathRemoteStatus, answer(200, []byte(head+`}}`)))
	if f, err := client.RemoteFeatures(t.Context()); err != nil || f != nil {
		t.Fatal("M2 status reply is not none", f, err)
	}
}
