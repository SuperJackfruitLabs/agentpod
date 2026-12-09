package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

type recorded struct {
	mu     sync.Mutex
	method string
	path   string
	query  string
	body   map[string]any
	calls  int
}

func (r *recorded) server(t *testing.T, reply string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var got map[string]any
		_ = json.NewDecoder(req.Body).Decode(&got)
		r.mu.Lock()
		r.method, r.path, r.query, r.body = req.Method, req.URL.Path, req.URL.RawQuery, got
		r.calls++
		r.mu.Unlock()
		_, _ = w.Write([]byte(reply))
	}))
	t.Cleanup(srv.Close)
	return srv
}

func (r *recorded) snapshot() (string, string, string, map[string]any, int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.method, r.path, r.query, r.body, r.calls
}

// TestBenchStageAddSendsTheWholeStage: every flag lands in its field, --repo specs become
// repository objects, and --worker with its arguments becomes the worker command.
func TestBenchStageAddSendsTheWholeStage(t *testing.T) {
	bin := build(t)
	rec := &recorded{}
	srv := rec.server(t, `{"ok":true}`)
	env := []string{"AGENTPOD_HUB=" + srv.URL, "AGENTPOD_TOKEN=" + jwtish("prn_operator", "human")}
	_, code := run(t, bin, env, "bench", "stage", "add", "review", "--board", "brd_0123456789abcdef", "--station", "st_1",
		"--agent", "agt_abc123", "--checkpoint-repo", "app",
		"--repo", "name=app,provider=forge,repository=o/app,clone=ssh://git@forge.test:2222/o/app.git,base=main",
		"--repo", "name=lib,provider=github,repository=o/lib,clone=https://github.com/o/lib.git,format=sha256",
		"--worker", "/usr/libexec/w", "--worker-arg", "--fast", "--env", "LANG=C.UTF-8", "--launch", "registered-v1",
		"--source-tenant", "tnt_1", "--stage-id", "stg_review", "--bridge-key", "bench-review", "--repin")
	if code != 0 {
		t.Fatalf("exit = %d", code)
	}
	method, path, _, body, _ := rec.snapshot()
	if method != http.MethodPost || path != "/api/admin/bench/stages" {
		t.Fatalf("called %s %s", method, path)
	}
	want := map[string]any{
		"name": "review", "boardId": "brd_0123456789abcdef", "stationId": "st_1", "agentId": "agt_abc123", "checkpointRepository": "app",
		"sourceTenantId": "tnt_1", "stageId": "stg_review", "bridgeKey": "bench-review", "repin": true,
		"repositories": []any{
			map[string]any{"name": "app", "provider": "forge", "repository": "o/app", "cloneUrl": "ssh://git@forge.test:2222/o/app.git", "base": "main"},
			map[string]any{"name": "lib", "provider": "github", "repository": "o/lib", "cloneUrl": "https://github.com/o/lib.git", "objectFormat": "sha256"},
		},
		"worker": map[string]any{"arguments": []any{"/usr/libexec/w", "--fast"}, "environment": map[string]any{"LANG": "C.UTF-8"}, "launch": "registered-v1"},
	}
	if mustJSON(t, body) != mustJSON(t, want) {
		t.Errorf("body = %s\nwant   %s", mustJSON(t, body), mustJSON(t, want))
	}
}

// TestBenchStageAddRemoteSendsExecutionAndBenchNode: a remote stage names its bench node instead of
// a worker; the request body carries both fields and no worker.
func TestBenchStageAddRemoteSendsExecutionAndBenchNode(t *testing.T) {
	bin := build(t)
	rec := &recorded{}
	srv := rec.server(t, `{"ok":true}`)
	env := []string{"AGENTPOD_HUB=" + srv.URL, "AGENTPOD_TOKEN=" + jwtish("prn_operator", "human")}
	_, code := run(t, bin, env, "bench", "stage", "add", "review", "--board", "brd_0123456789abcdef", "--station", "st_1",
		"--agent", "agt_abc123", "--checkpoint-repo", "app", "--repo", "name=app,provider=forge,repository=o/app,clone=/r/app",
		"--execution", "remote", "--bench-node", "node_x")
	if code != 0 {
		t.Fatalf("exit = %d", code)
	}
	_, _, _, body, _ := rec.snapshot()
	want := map[string]any{
		"name": "review", "boardId": "brd_0123456789abcdef", "stationId": "st_1", "agentId": "agt_abc123", "checkpointRepository": "app",
		"execution": "remote", "benchNodeId": "node_x",
		"repositories": []any{map[string]any{"name": "app", "provider": "forge", "repository": "o/app", "cloneUrl": "/r/app"}},
	}
	if mustJSON(t, body) != mustJSON(t, want) {
		t.Errorf("body = %s\nwant   %s", mustJSON(t, body), mustJSON(t, want))
	}
	// A remote stage still needs its bench node; one-shot still needs its worker; an unknown execution never leaves the client.
	for _, extra := range [][]string{{"--execution", "remote"}, {"--execution", "one-shot"}, {"--execution", "elsewhere", "--worker", "/w"}} {
		_, code := run(t, bin, env, append([]string{"bench", "stage", "add", "review", "--board", "brd_0123456789abcdef", "--station", "st_1",
			"--agent", "agt_abc123", "--checkpoint-repo", "app", "--repo", "name=app,provider=forge,repository=o/app,clone=/r/app"}, extra...)...)
		if code != 2 {
			t.Errorf("%v: exit = %d, want 2", extra, code)
		}
	}
	if _, _, _, _, calls := rec.snapshot(); calls != 1 {
		t.Errorf("the hub was called %d times, want 1", calls)
	}
	if _, code := run(t, bin, env, "bench", "stage", "set", "review", "--execution", "remote", "--bench-node", "node_y"); code != 0 {
		t.Fatalf("set: exit = %d", code)
	}
	if _, _, _, body, _ = rec.snapshot(); mustJSON(t, body) != `{"benchNodeId":"node_y","execution":"remote"}` {
		t.Errorf("set body %v", body)
	}
}

// TestBenchStageSetSendsOnlyWhatWasAsked: moving a stage's board is a PATCH naming the board and
// nothing else, so the node keeps its repositories and worker as installed.
func TestBenchStageSetSendsOnlyWhatWasAsked(t *testing.T) {
	bin := build(t)
	rec := &recorded{}
	srv := rec.server(t, `{"ok":true}`)
	env := []string{"AGENTPOD_HUB=" + srv.URL, "AGENTPOD_TOKEN=" + jwtish("prn_operator", "human")}
	if _, code := run(t, bin, env, "bench", "stage", "set", "review", "--board", "brd_fedcba9876543210"); code != 0 {
		t.Fatalf("exit = %d", code)
	}
	_, path, _, body, _ := rec.snapshot()
	if path != "/api/admin/bench/stages/review" || mustJSON(t, body) != `{"boardId":"brd_fedcba9876543210"}` {
		t.Errorf("PATCH %s %v", path, body)
	}
	if _, code := run(t, bin, env, "bench", "stage", "set", "review", "--refresh"); code != 0 {
		t.Fatalf("refresh: exit = %d", code)
	}
	if _, _, _, body, _ = rec.snapshot(); mustJSON(t, body) != `{"refresh":true}` {
		t.Errorf("refresh body %v", body)
	}
	// --keep-bench is sent only when given, both ways, so another `set` never resets the stage's choice.
	for args, want := range map[string]string{"--keep-bench": `{"keepBench":true}`, "--keep-bench=false": `{"keepBench":false}`} {
		if _, code := run(t, bin, env, "bench", "stage", "set", "review", args); code != 0 {
			t.Fatalf("%s: exit = %d", args, code)
		}
		if _, _, _, body, _ = rec.snapshot(); mustJSON(t, body) != want {
			t.Errorf("%s: body %v", args, body)
		}
	}
}

// TestBenchStageCardsChoose: --cards-choose and --default-repo mark a stage whose cards choose its
// repositories; on set, only what is given is sent, and --cards-choose=false or --no-default-repo
// turn them off.
func TestBenchStageCardsChoose(t *testing.T) {
	bin := build(t)
	rec := &recorded{}
	srv := rec.server(t, `{"ok":true}`)
	env := []string{"AGENTPOD_HUB=" + srv.URL, "AGENTPOD_TOKEN=" + jwtish("prn_operator", "human")}
	if _, code := run(t, bin, env, "bench", "stage", "add", "review", "--board", "brd_0123456789abcdef", "--station", "st_1",
		"--agent", "agt_abc123", "--checkpoint-repo", "app", "--worker", "/w", "--cards-choose", "--default-repo", "app",
		"--repo", "name=api,provider=forge,repository=o/api,clone=/r/api", "--repo", "name=app,provider=forge,repository=o/app,clone=/r/app"); code != 0 {
		t.Fatalf("add: exit = %d", code)
	}
	if _, _, _, body, _ := rec.snapshot(); body["cardsChoose"] != true || mustJSON(t, body["defaultRepositories"]) != `["app"]` {
		t.Errorf("add body %v", body)
	}
	for _, c := range []struct {
		args []string
		want string
	}{
		{[]string{"--cards-choose"}, `{"cardsChoose":true}`},
		{[]string{"--cards-choose=false"}, `{"cardsChoose":false}`},
		{[]string{"--default-repo", "api", "--default-repo", "app"}, `{"defaultRepositories":["api","app"]}`},
		{[]string{"--no-default-repo"}, `{"defaultRepositories":[]}`},
	} {
		if _, code := run(t, bin, env, append([]string{"bench", "stage", "set", "review"}, c.args...)...); code != 0 {
			t.Fatalf("%v: exit = %d", c.args, code)
		}
		if _, _, _, body, _ := rec.snapshot(); mustJSON(t, body) != c.want {
			t.Errorf("%v: body %v, want %s", c.args, body, c.want)
		}
	}
}

func TestBenchRefusalsNeverLeaveTheClient(t *testing.T) {
	bin := build(t)
	rec := &recorded{}
	srv := rec.server(t, `{"ok":true}`)
	env := []string{"AGENTPOD_HUB=" + srv.URL, "AGENTPOD_TOKEN=" + jwtish("prn_operator", "human")}
	full := []string{"--board", "brd_1", "--station", "st_1", "--agent", "agt_1", "--checkpoint-repo", "app", "--worker", "/w"}
	for name, args := range map[string][]string{
		"add, no name":          append([]string{"bench", "stage", "add"}, full...),
		"add, no repo":          append([]string{"bench", "stage", "add", "review"}, full...),
		"add, half a repo":      append(append([]string{"bench", "stage", "add", "review"}, full...), "--repo", "name=app,provider=forge"),
		"add, unknown repo key": append(append([]string{"bench", "stage", "add", "review"}, full...), "--repo", "name=app,provider=forge,repository=o/a,clone=/r,token=x"),
		"add, refresh":          append(append([]string{"bench", "stage", "add", "review", "--refresh"}, full...), "--repo", "name=app,provider=forge,repository=o/a,clone=/r"),
		"set, nothing":          {"bench", "stage", "set", "review"},
		"set, args no worker":   {"bench", "stage", "set", "review", "--worker-arg", "x"},
		"set, bridge key":       {"bench", "stage", "set", "review", "--bridge-key", "k"},
		"set, default and none": {"bench", "stage", "set", "review", "--default-repo", "app", "--no-default-repo"},
		"add, no default":       append(append([]string{"bench", "stage", "add", "review", "--no-default-repo"}, full...), "--repo", "name=app,provider=forge,repository=o/a,clone=/r"),
		"rm, no name":           {"bench", "stage", "rm"},
		"doctor, nothing":       {"bench", "doctor"},
		"doctor, both":          {"bench", "doctor", "review", "--station", "st_1"},
		"unknown verb":          {"bench", "stage", "move"},
	} {
		if _, code := run(t, bin, env, args...); code != 2 {
			t.Errorf("%s: exit = %d, want 2", name, code)
		}
	}
	if _, _, _, _, calls := rec.snapshot(); calls != 0 {
		t.Errorf("%d refused invocations reached the hub", calls)
	}
}

// TestBenchDoctorPrintsPassAndFailLines: one line per check, a failure's next step under it, the
// manual steps, and exit 1 when anything failed.
func TestBenchDoctorPrintsPassAndFailLines(t *testing.T) {
	bin := build(t)
	rec := &recorded{}
	srv := rec.server(t, `{"ok":false,"checks":[
		{"check":"hub: checkpoint coordinator","ok":true,"detail":"PROPOSED_CHECKPOINT_COORDINATOR=true"},
		{"check":"benchd: reachable","ok":false,"detail":"the bench daemon did not answer","next":"Host step: start benchd"},
		{"check":"benchd: storage","ok":null,"detail":"not checked"},
		{"check":"stage: SuperPipeline stage","ok":null,"warn":true,"detail":"no stage id","next":"fleet bench stage set review --stage-id STAGE_ID"}],
		"manual":["SuperPipeline: link the board agent"],"checkpointPolicy":{"kind":"superbench"}}`)
	env := []string{"AGENTPOD_HUB=" + srv.URL, "AGENTPOD_TOKEN=" + jwtish("prn_operator", "human")}
	out, code := run(t, bin, env, "bench", "doctor", "--station", "st_1")
	if code != 1 {
		t.Fatalf("exit = %d, want 1 for a failed check", code)
	}
	_, path, query, _, _ := rec.snapshot()
	if path != "/api/admin/bench/doctor" || query != "station=st_1" {
		t.Errorf("asked %s?%s", path, query)
	}
	for _, line := range []string{"PASS  hub: checkpoint coordinator", "FAIL  benchd: reachable", "      next: Host step: start benchd",
		"SKIP  benchd: storage", "WARN  stage: SuperPipeline stage", "      next: fleet bench stage set review --stage-id STAGE_ID", "Manual steps", "  - SuperPipeline: link the board agent", "The stage's checkpointPolicy for SuperPipeline:", `"kind": "superbench"`} {
		if !strings.Contains(out, line) {
			t.Errorf("output lacks %q:\n%s", line, out)
		}
	}
	if strings.Contains(out, "next: Host step: start benchd\n      next") {
		t.Error("a passing check printed a next step")
	}
}

// TestBenchDoctorNamesTheCardPolicyField: a stage whose cards choose reports its policy as
// cardCheckpointPolicy, and the doctor prints it under that name, the SuperPipeline field it goes in;
// a person copies the name with the value.
func TestBenchDoctorNamesTheCardPolicyField(t *testing.T) {
	bin := build(t)
	rec := &recorded{}
	srv := rec.server(t, `{"ok":true,"checks":[{"check":"hub: checkpoint coordinator","ok":true,"detail":"on"}],
		"manual":[],"cardCheckpointPolicy":{"version":"superpipeline.checkpoint-policy.v2"}}`)
	env := []string{"AGENTPOD_HUB=" + srv.URL, "AGENTPOD_TOKEN=" + jwtish("prn_operator", "human")}
	out, code := run(t, bin, env, "bench", "doctor", "review")
	if code != 0 {
		t.Fatalf("exit = %d, want 0:\n%s", code, out)
	}
	if !strings.Contains(out, "The stage's cardCheckpointPolicy for SuperPipeline:") || !strings.Contains(out, `"superpipeline.checkpoint-policy.v2"`) {
		t.Errorf("the card policy is not printed under its field:\n%s", out)
	}
	if strings.Contains(out, "The stage's checkpointPolicy") {
		t.Errorf("a card stage's policy was named checkpointPolicy:\n%s", out)
	}
}

// TestBenchStageRmRestoreToken: --restore-token asks the hub to restore the stage's roster row's
// previous claim token in the same DELETE; without it the DELETE is unchanged. It is refused on add and set.
func TestBenchStageRmRestoreToken(t *testing.T) {
	bin := build(t)
	rec := &recorded{}
	srv := rec.server(t, `{"removed":"review"}`)
	env := []string{"AGENTPOD_HUB=" + srv.URL, "AGENTPOD_TOKEN=" + jwtish("prn_operator", "human")}
	for _, c := range []struct{ flag, query string }{{"", ""}, {"--restore-token", "restoreToken=true"}} {
		cmd := []string{"bench", "stage", "rm", "review"}
		if c.flag != "" {
			cmd = append(cmd, c.flag)
		}
		if _, code := run(t, bin, env, cmd...); code != 0 {
			t.Fatalf("%q: exit = %d", c.flag, code)
		}
		if method, path, query, _, _ := rec.snapshot(); method != http.MethodDelete || path != "/api/admin/bench/stages/review" || query != c.query {
			t.Errorf("%q: %s %s?%s", c.flag, method, path, query)
		}
	}
	_, _, _, _, before := rec.snapshot()
	for _, args := range [][]string{{"bench", "stage", "set", "review", "--restore-token"}, {"bench", "stage", "rm", "--restore-token"}} {
		if _, code := run(t, bin, env, args...); code != 2 {
			t.Errorf("%v: exit = %d, want 2", args, code)
		}
	}
	if _, _, _, _, calls := rec.snapshot(); calls != before {
		t.Errorf("a refused invocation reached the hub")
	}
}

// TestBridgeSwitchCheckAndRestoreToken: switch-check is a read; restore-token is a POST naming the
// row and carrying no token.
func TestBridgeSwitchCheckAndRestoreToken(t *testing.T) {
	bin := build(t)
	rec := &recorded{}
	srv := rec.server(t, `{"rows":[]}`)
	env := []string{"AGENTPOD_HUB=" + srv.URL, "AGENTPOD_TOKEN=" + jwtish("prn_operator", "human")}
	if _, code := run(t, bin, env, "bridge", "switch-check"); code != 0 {
		t.Fatalf("switch-check: exit = %d", code)
	}
	if method, path, _, _, _ := rec.snapshot(); method != http.MethodGet || path != "/api/admin/bridge/agents/switch-check" {
		t.Errorf("switch-check called %s %s", method, path)
	}
	if _, code := run(t, bin, env, "bridge", "restore-token", "reviewer"); code != 0 {
		t.Fatalf("restore-token: exit = %d", code)
	}
	if method, path, _, body, _ := rec.snapshot(); method != http.MethodPost || path != "/api/admin/bridge/agents/reviewer/restore-token" || len(body) != 0 {
		t.Errorf("restore-token called %s %s with %v", method, path, body)
	}
	if _, code := run(t, bin, env, "bridge", "restore-token"); code != 2 {
		t.Errorf("restore-token with no KEY: exit = %d, want 2", code)
	}
}

// TestBenchDoctorStationForARemoteStage: --station S --execution remote --bench-node N asks the hub
// about the stage the station will serve; the two flags travel together, only with --station.
func TestBenchDoctorStationForARemoteStage(t *testing.T) {
	bin := build(t)
	rec := &recorded{}
	srv := rec.server(t, `{"ok":true,"checks":[],"manual":[]}`)
	env := []string{"AGENTPOD_HUB=" + srv.URL, "AGENTPOD_TOKEN=" + jwtish("prn_operator", "human")}
	if out, code := run(t, bin, env, "bench", "doctor", "--station", "st_1", "--execution", "remote", "--bench-node", "node_b"); code != 0 {
		t.Fatalf("exit = %d:\n%s", code, out)
	}
	if _, path, query, _, _ := rec.snapshot(); path != "/api/admin/bench/doctor" || query != "benchNode=node_b&execution=remote&station=st_1" {
		t.Errorf("asked %s?%s", path, query)
	}
	_, _, _, _, before := rec.snapshot()
	for name, args := range map[string][]string{
		"stage and execution":   {"bench", "doctor", "review", "--execution", "remote", "--bench-node", "node_b"},
		"remote, no bench node": {"bench", "doctor", "--station", "st_1", "--execution", "remote"},
		"bench node, no remote": {"bench", "doctor", "--station", "st_1", "--bench-node", "node_b"},
		"unknown execution":     {"bench", "doctor", "--station", "st_1", "--execution", "elsewhere"},
	} {
		if _, code := run(t, bin, env, args...); code != 2 {
			t.Errorf("%s: exit = %d, want 2", name, code)
		}
	}
	if _, _, _, _, calls := rec.snapshot(); calls != before {
		t.Errorf("a refused invocation reached the hub")
	}
}

// TestBenchStageAllowUnchanged: --allow-unchanged is sent only when given, both ways, on add and set.
func TestBenchStageAllowUnchanged(t *testing.T) {
	bin := build(t)
	rec := &recorded{}
	srv := rec.server(t, `{"ok":true}`)
	env := []string{"AGENTPOD_HUB=" + srv.URL, "AGENTPOD_TOKEN=" + jwtish("prn_operator", "human")}
	if _, code := run(t, bin, env, "bench", "stage", "add", "verify", "--board", "brd_0123456789abcdef", "--station", "st_1",
		"--agent", "agt_abc123", "--checkpoint-repo", "app", "--repo", "name=app,provider=forge,repository=o/app,clone=/r/app",
		"--worker", "/w", "--allow-unchanged"); code != 0 {
		t.Fatalf("add: exit = %d", code)
	}
	if _, _, _, body, _ := rec.snapshot(); body["allowUnchanged"] != true {
		t.Errorf("add body %v", body)
	}
	for args, want := range map[string]string{"--allow-unchanged": `{"allowUnchanged":true}`, "--allow-unchanged=false": `{"allowUnchanged":false}`,
		"--keep-bench": `{"keepBench":true}`} {
		if _, code := run(t, bin, env, "bench", "stage", "set", "verify", args); code != 0 {
			t.Fatalf("%s: exit = %d", args, code)
		}
		if _, _, _, body, _ := rec.snapshot(); mustJSON(t, body) != want {
			t.Errorf("%s: body %v, want %s", args, body, want)
		}
	}
}

// TestBenchStageChecksOnly: --checks-only is sent only when given, both ways, on add and set.
func TestBenchStageChecksOnly(t *testing.T) {
	bin := build(t)
	rec := &recorded{}
	srv := rec.server(t, `{"ok":true}`)
	env := []string{"AGENTPOD_HUB=" + srv.URL, "AGENTPOD_TOKEN=" + jwtish("prn_operator", "human")}
	if _, code := run(t, bin, env, "bench", "stage", "add", "check", "--board", "brd_0123456789abcdef", "--station", "st_1",
		"--agent", "agt_abc123", "--checkpoint-repo", "app", "--repo", "name=app,provider=forge,repository=o/app,clone=/r/app",
		"--execution", "remote", "--bench-node", "node_bench", "--checks-only"); code != 0 {
		t.Fatalf("add: exit = %d", code)
	}
	if _, _, _, body, _ := rec.snapshot(); body["checksOnly"] != true || body["execution"] != "remote" {
		t.Errorf("add body %v", body)
	}
	for args, want := range map[string]string{"--checks-only": `{"checksOnly":true}`, "--checks-only=false": `{"checksOnly":false}`} {
		if _, code := run(t, bin, env, "bench", "stage", "set", "check", args); code != 0 {
			t.Fatalf("%s: exit = %d", args, code)
		}
		if _, _, _, body, _ := rec.snapshot(); mustJSON(t, body) != want {
			t.Errorf("%s: body %v, want %s", args, body, want)
		}
	}
	if _, code := run(t, bin, env, "bench", "stage", "set", "check", "--keep-bench"); code != 0 {
		t.Fatal("set without --checks-only")
	}
	if _, _, _, body, _ := rec.snapshot(); body["checksOnly"] != nil {
		t.Errorf("--checks-only sent when not given: %v", body)
	}
}

// TestBenchStageTaskTimeout: --task-timeout is sent in whole seconds, only when given; a value that is
// not a whole-second duration exits 2 and reaches no hub. The bounds are the hub's.
func TestBenchStageTaskTimeout(t *testing.T) {
	bin := build(t)
	rec := &recorded{}
	srv := rec.server(t, `{"ok":true}`)
	env := []string{"AGENTPOD_HUB=" + srv.URL, "AGENTPOD_TOKEN=" + jwtish("prn_operator", "human")}
	if _, code := run(t, bin, env, "bench", "stage", "add", "verify", "--board", "brd_0123456789abcdef", "--station", "st_1",
		"--agent", "agt_abc123", "--checkpoint-repo", "app", "--repo", "name=app,provider=forge,repository=o/app,clone=/r/app",
		"--worker", "/w", "--task-timeout", "45m"); code != 0 {
		t.Fatalf("add: exit = %d", code)
	}
	if _, _, _, body, _ := rec.snapshot(); body["taskTimeoutSeconds"] != float64(2700) {
		t.Errorf("add body %v", body)
	}
	for args, want := range map[string]string{"1h": `{"taskTimeoutSeconds":3600}`, "90s": `{"taskTimeoutSeconds":90}`} {
		if _, code := run(t, bin, env, "bench", "stage", "set", "verify", "--task-timeout", args); code != 0 {
			t.Fatalf("%s: exit = %d", args, code)
		}
		if _, _, _, body, _ := rec.snapshot(); mustJSON(t, body) != want {
			t.Errorf("%s: body %v, want %s", args, body, want)
		}
	}
	// Not given: not sent, so a set keeps the stage's own.
	if _, code := run(t, bin, env, "bench", "stage", "set", "verify", "--keep-bench"); code != 0 {
		t.Fatalf("keep-bench: exit = %d", code)
	}
	if _, _, _, body, _ := rec.snapshot(); mustJSON(t, body) != `{"keepBench":true}` {
		t.Errorf("keep-bench body %v", body)
	}
	_, _, _, _, before := rec.snapshot()
	for _, bad := range []string{"45", "0s", "-5m", "1.5s", "soon"} {
		out, code := run(t, bin, env, "bench", "stage", "set", "verify", "--task-timeout", bad)
		if code != 2 || !strings.Contains(out, "--task-timeout takes a duration") {
			t.Errorf("%q: exit %d, %s", bad, code, out)
		}
	}
	if _, _, _, _, calls := rec.snapshot(); calls != before {
		t.Errorf("a refused --task-timeout reached the hub")
	}
}
