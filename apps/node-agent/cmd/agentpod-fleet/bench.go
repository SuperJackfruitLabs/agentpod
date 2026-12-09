package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/fleetcli"
)

// fleetBench sets up SuperBench stages from the hub: the node's coordinator registry and the
// hub's checkpoint profile, written together, with the node's own digest and no restart. watch and
// unwatch (bench_watch.go) give a workspace admin read-only SSH access to a card's bench.
func fleetBench(args []string) {
	if len(args) == 0 || helpRequested(args) {
		fmt.Println(fleetcli.BenchUsage)
		if len(args) == 0 {
			os.Exit(2)
		}
		return
	}
	switch args[0] {
	case "stage":
		fleetBenchStage(args[1:])
	case "doctor":
		fleetBenchDoctor(args[1:])
	case "watch":
		fleetBenchWatch(args[1:])
	case "unwatch":
		fleetBenchUnwatch(args[1:])
	default:
		fmt.Fprintln(os.Stderr, fleetcli.BenchUsage)
		os.Exit(2)
	}
}

const benchStagesPath = "/api/admin/bench/stages"

// parseBenchRepo reads one --repo: name=N,provider=forge|github,repository=OWNER/REPO,clone=URL
// with optional base=BRANCH and format=sha1|sha256. Parts are split on commas, so no value may
// hold one; a clone URL with a comma in it is not supported.
func parseBenchRepo(v string) (map[string]any, error) {
	out := map[string]any{}
	keys := map[string]string{"name": "name", "provider": "provider", "repository": "repository", "clone": "cloneUrl",
		"base": "base", "format": "objectFormat"}
	for _, part := range strings.Split(v, ",") {
		k, val, ok := strings.Cut(part, "=")
		field, known := keys[k]
		if !ok || !known || val == "" {
			return nil, fmt.Errorf("--repo %q: each part is KEY=VALUE with KEY one of name, provider, repository, clone, base, format", v)
		}
		if _, dup := out[field]; dup {
			return nil, fmt.Errorf("--repo %q: %s given twice", v, k)
		}
		out[field] = val
	}
	for _, k := range []string{"name", "provider", "repository", "clone"} {
		if _, ok := out[keys[k]]; !ok {
			return nil, fmt.Errorf("--repo %q needs %s=", v, k)
		}
	}
	return out, nil
}

// taskTimeoutSeconds reads --task-timeout: a duration such as 45m or 1h, in whole seconds. The hub
// holds the bounds (5 to 60 minutes) and refuses anything outside them.
func taskTimeoutSeconds(v string) (int64, error) {
	d, err := time.ParseDuration(v)
	if err != nil || d <= 0 || d%time.Second != 0 {
		return 0, fmt.Errorf("--task-timeout takes a duration in whole seconds, such as 45m or 1h, got %q", v)
	}
	return int64(d / time.Second), nil
}

func fleetBenchStage(args []string) {
	if len(args) == 0 || helpRequested(args) {
		fmt.Println(fleetcli.BenchUsage)
		if len(args) == 0 {
			os.Exit(2)
		}
		return
	}
	fs := flag.NewFlagSet("fleet bench stage", flag.ExitOnError)
	board := fs.String("board", "", "SuperPipeline board id (brd_)")
	station := fs.String("station", "", "station id the stage runs on")
	agent := fs.String("agent", "", "the SuperPipeline board agent (agt_) linked to the station's occupant")
	sourceTenant := fs.String("source-tenant", "", "the SuperPipeline tenant (tnt_); default: this workspace's other stages'")
	stageID := fs.String("stage-id", "", "the SuperPipeline stage it serves, named in the printed policy's next step")
	bridgeKey := fs.String("bridge-key", "", "roster key for the stage's bridge row (add)")
	checkpointRepo := fs.String("checkpoint-repo", "", "the repository the harness starts in")
	worker := fs.String("worker", "", "absolute path of the worker command on the bench host")
	launch := fs.String("launch", "", "registered-v1 (default) or grouped")
	execution := fs.String("execution", "", "one-shot (the default: the bench host runs --worker) or remote (the station's agent works in the bench from its own node)")
	benchNode := fs.String("bench-node", "", "with --execution remote: the node whose bench host holds the card's bench")
	repin := fs.Bool("repin", false, "re-pin the node registry's worker and coordinator digests to the installed bytes")
	refresh := fs.Bool("refresh", false, "re-derive the hub's pins and the node's target, changing nothing else (set)")
	keepBench := fs.Bool("keep-bench", false, "never clear this stage's benches, even once a card is done, cancelled or dormant; --keep-bench=false clears them again (the default)")
	allowUnchanged := fs.Bool("allow-unchanged", false, "the stage's work may settle with no new commit (reproduce, verify); --allow-unchanged=false refuses that again (the default)")
	checksOnly := fs.Bool("checks-only", false, "a remote stage that only checks the work, in its own copy of the card's bench; settles the writer's checkpoint unchanged (--checks-only=false turns it off)")
	taskTimeout := fs.String("task-timeout", "", "how long one card's task may run, and a remote stage's turn with its retries: 5m to 60m (default 30m)")
	cardsChoose := fs.Bool("cards-choose", false, "each card chooses its repositories from --repo, the allow-list (set: --cards-choose=false turns it off)")
	noDefault := fs.Bool("no-default-repo", false, "remove the stage's default repositories (set)")
	restoreToken := fs.Bool("restore-token", false, "rm: also return the stage's roster row to the claim token it held before add switched it")
	var repos, workerArgs, env, defaults repeatable
	fs.Var(&repos, "repo", "name=N,provider=forge|github,repository=OWNER/REPO,clone=URL[,base=B][,format=sha1|sha256] (repeatable)")
	fs.Var(&workerArgs, "worker-arg", "one argument after --worker (repeatable)")
	fs.Var(&env, "env", "KEY=VALUE for the worker: PATH, LANG, LC_ALL, TZ or TERM (repeatable)")
	fs.Var(&defaults, "default-repo", "with --cards-choose: a repository a card that names none gets (repeatable)")

	verb := args[0]
	switch verb {
	case "list":
		fleetGet(benchStagesPath, nil)
		return
	case "rm":
		if len(args) < 2 || args[1] == "" || strings.HasPrefix(args[1], "-") {
			fmt.Fprintf(os.Stderr, "rm requires a stage NAME\n\n%s\n", fleetcli.BenchUsage)
			os.Exit(2)
		}
		_ = fs.Parse(args[2:]) // the FlagSet reports a bad flag itself
		path := benchStagesPath + "/" + url.PathEscape(args[1])
		if *restoreToken {
			path += "?restoreToken=true"
		}
		fleetSkillJSON(http.MethodDelete, path, nil)
		return
	case "add", "set":
	default:
		fmt.Fprintln(os.Stderr, fleetcli.BenchUsage)
		os.Exit(2)
	}
	if len(args) < 2 || strings.HasPrefix(args[1], "-") {
		fmt.Fprintf(os.Stderr, "%s requires a stage NAME\n\n%s\n", verb, fleetcli.BenchUsage)
		os.Exit(2)
	}
	name := args[1]
	_ = fs.Parse(args[2:]) // the FlagSet reports a bad flag itself
	if *restoreToken {
		fmt.Fprintln(os.Stderr, "--restore-token is for rm (or fleet bridge restore-token KEY)")
		os.Exit(2)
	}

	body := map[string]any{}
	if *execution != "" && *execution != "one-shot" && *execution != "remote" {
		fmt.Fprintf(os.Stderr, "--execution is one-shot or remote, got %q\n", *execution)
		os.Exit(2)
	}
	for field, v := range map[string]string{"boardId": *board, "stationId": *station, "agentId": *agent, "sourceTenantId": *sourceTenant,
		"stageId": *stageID, "checkpointRepository": *checkpointRepo, "execution": *execution, "benchNodeId": *benchNode} {
		if v != "" {
			body[field] = v
		}
	}
	if len(repos) > 0 {
		list := []any{}
		for _, r := range repos {
			parsed, err := parseBenchRepo(r)
			if err != nil {
				fmt.Fprintln(os.Stderr, err)
				os.Exit(2)
			}
			list = append(list, parsed)
		}
		body["repositories"] = list
	}
	if *worker != "" {
		w := map[string]any{"arguments": append([]string{*worker}, workerArgs...)}
		if len(env) > 0 {
			e := map[string]string{}
			for _, kv := range env {
				k, v, ok := strings.Cut(kv, "=")
				if !ok || k == "" {
					fmt.Fprintf(os.Stderr, "--env takes KEY=VALUE, got %q\n", kv)
					os.Exit(2)
				}
				e[k] = v
			}
			w["environment"] = e
		}
		if *launch != "" {
			w["launch"] = *launch
		}
		body["worker"] = w
	} else if len(workerArgs) > 0 || len(env) > 0 || *launch != "" {
		fmt.Fprintln(os.Stderr, "--worker-arg, --env and --launch describe the worker: give --worker with them")
		os.Exit(2)
	}
	if *repin {
		body["repin"] = true
	}
	// Sent only when given, so a `set` that does not name one leaves the stage's choice alone.
	given := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { given[f.Name] = true })
	if given["keep-bench"] {
		body["keepBench"] = *keepBench
	}
	if given["allow-unchanged"] {
		body["allowUnchanged"] = *allowUnchanged
	}
	if given["checks-only"] {
		body["checksOnly"] = *checksOnly
	}
	if given["task-timeout"] {
		seconds, err := taskTimeoutSeconds(*taskTimeout)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(2)
		}
		body["taskTimeoutSeconds"] = seconds
	}
	if given["cards-choose"] {
		body["cardsChoose"] = *cardsChoose
	}
	if len(defaults) > 0 && *noDefault {
		fmt.Fprintln(os.Stderr, "--default-repo and --no-default-repo contradict each other: give one")
		os.Exit(2)
	}
	if len(defaults) > 0 {
		body["defaultRepositories"] = []string(defaults)
	}

	if verb == "add" {
		if *bridgeKey != "" {
			body["bridgeKey"] = *bridgeKey
		}
		if *refresh {
			fmt.Fprintln(os.Stderr, "--refresh is for set; add derives everything anyway")
			os.Exit(2)
		}
		if *noDefault {
			fmt.Fprintln(os.Stderr, "--no-default-repo is for set; a new stage has no default unless --default-repo gives one")
			os.Exit(2)
		}
		missing := []string{}
		required := []struct{ name, field string }{{"--board", "boardId"}, {"--station", "stationId"}, {"--agent", "agentId"},
			{"--repo", "repositories"}, {"--checkpoint-repo", "checkpointRepository"}, {"--worker", "worker"}}
		if *execution == "remote" {
			// A remote stage runs no worker on the bench host; it names the bench host's node instead.
			required[len(required)-1] = struct{ name, field string }{"--bench-node", "benchNodeId"}
		}
		for _, f := range required {
			if _, ok := body[f.field]; !ok {
				missing = append(missing, f.name)
			}
		}
		if len(missing) > 0 {
			fmt.Fprintf(os.Stderr, "add requires %v\n\n%s\n", missing, fleetcli.BenchUsage)
			os.Exit(2)
		}
		body["name"] = name
		fleetSkillJSON(http.MethodPost, benchStagesPath, body)
		return
	}
	if *bridgeKey != "" {
		fmt.Fprintln(os.Stderr, "--bridge-key is for add; the stage keeps its roster row (move it with fleet bridge set)")
		os.Exit(2)
	}
	if *refresh {
		body["refresh"] = true
	}
	if *noDefault {
		body["defaultRepositories"] = []string{}
	}
	if len(body) == 0 {
		// A PATCH with nothing in it would change nothing; say so rather than answer "done".
		fmt.Fprintf(os.Stderr, "set needs at least one field to change (or --refresh)\n\n%s\n", fleetcli.BenchUsage)
		os.Exit(2)
	}
	fleetSkillJSON(http.MethodPatch, benchStagesPath+"/"+url.PathEscape(name), body)
}

type benchDoctorReport struct {
	OK     bool `json:"ok"`
	Checks []struct {
		Check  string `json:"check"`
		OK     *bool  `json:"ok"`
		Detail string `json:"detail"`
		Next   string `json:"next"`
		Warn   bool   `json:"warn"`
	} `json:"checks"`
	Manual []string `json:"manual"`
	// One or the other, named for the SuperPipeline stage field it goes in: a person copies the name
	// with the value.
	CheckpointPolicy     json.RawMessage `json:"checkpointPolicy"`
	CardCheckpointPolicy json.RawMessage `json:"cardCheckpointPolicy"`
}

// fleetBenchDoctor prints one line per check, PASS or FAIL with its next step, then the steps no
// verb here can take. Exit 0 when every check passed, 1 when one failed.
func fleetBenchDoctor(args []string) {
	fs := flag.NewFlagSet("fleet bench doctor", flag.ExitOnError)
	station := fs.String("station", "", "check a station with no stage yet")
	execution := fs.String("execution", "", "with --station: the stage it will serve is one-shot (the default) or remote")
	benchNode := fs.String("bench-node", "", "with --station --execution remote: the node whose bench host will hold the card's bench")
	asJSON := fs.Bool("json", false, "print the hub's report as JSON")
	name := ""
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		name, args = args[0], args[1:]
	}
	_ = fs.Parse(args) // the FlagSet reports a bad flag itself
	if (name == "") == (*station == "") {
		fmt.Fprintf(os.Stderr, "doctor takes a stage NAME or --station S\n\n%s\n", fleetcli.BenchUsage)
		os.Exit(2)
	}
	if (*execution != "" || *benchNode != "") && *station == "" {
		fmt.Fprintln(os.Stderr, "--execution and --bench-node describe the stage a station will serve: give them with --station; a stage's own doctor reads them from the stage")
		os.Exit(2)
	}
	if *execution != "" && *execution != "one-shot" && *execution != "remote" {
		fmt.Fprintf(os.Stderr, "--execution is one-shot or remote, got %q\n", *execution)
		os.Exit(2)
	}
	if (*execution == "remote") != (*benchNode != "") {
		fmt.Fprintln(os.Stderr, "a remote stage names its bench node: give --execution remote with --bench-node N, and --bench-node only with it")
		os.Exit(2)
	}
	q := url.Values{}
	if name != "" {
		q.Set("stage", name)
	} else {
		q.Set("station", *station)
	}
	if *execution == "remote" {
		q.Set("execution", "remote")
		q.Set("benchNode", *benchNode)
	}
	raw := fleetRequestBytes(http.MethodGet, "/api/admin/bench/doctor?"+q.Encode(), nil, "", 90*time.Second)
	if *asJSON {
		fmt.Println(string(raw))
		return
	}
	var report benchDoctorReport
	if err := json.Unmarshal(raw, &report); err != nil {
		fmt.Fprintf(os.Stderr, "the hub's doctor report did not parse: %v\n", err)
		os.Exit(1)
	}
	failed := renderBenchDoctor(os.Stdout, report)
	if failed {
		os.Exit(1)
	}
}

func renderBenchDoctor(w *os.File, report benchDoctorReport) bool {
	failed := false
	for _, c := range report.Checks {
		mark := "SKIP"
		if c.OK == nil && c.Warn {
			mark = "WARN"
		}
		if c.OK != nil && *c.OK {
			mark = "PASS"
		} else if c.OK != nil {
			mark, failed = "FAIL", true
		}
		fmt.Fprintf(w, "%s  %-34s %s\n", mark, c.Check, c.Detail)
		if c.Next != "" && mark != "PASS" {
			fmt.Fprintf(w, "      next: %s\n", c.Next)
		}
	}
	if len(report.Manual) > 0 {
		fmt.Fprintln(w, "\nManual steps (no fleet verb does these):")
		for _, m := range report.Manual {
			fmt.Fprintf(w, "  - %s\n", m)
		}
	}
	for _, p := range []struct {
		field  string
		policy json.RawMessage
	}{{"checkpointPolicy", report.CheckpointPolicy}, {"cardCheckpointPolicy", report.CardCheckpointPolicy}} {
		if len(p.policy) == 0 || string(p.policy) == "null" {
			continue
		}
		var pretty bytes.Buffer
		if json.Indent(&pretty, p.policy, "  ", "  ") == nil {
			fmt.Fprintf(w, "\nThe stage's %s for SuperPipeline:\n  %s\n", p.field, pretty.String())
		}
	}
	return failed
}
