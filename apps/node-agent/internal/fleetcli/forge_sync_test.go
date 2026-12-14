package fleetcli

import (
	"encoding/json"
	"strings"
	"testing"
)

const syncReply = `{"teams":[{"name":"agents","permission":"write","create":true,"addMembers":["coder-1","suite-bot"],"removeMembers":[],"addRepos":["acme/a"],"removeRepos":[]}],
"legacy":[{"team":"old","agentMembers":["coder-1"],"otherMembers":[],"action":"delete"}],
"secretsReadableByPRs":[{"repo":"acme/a","names":["DEPLOY_KEY"]}],"unmapped":["prn_x"],"conflicts":[]}`

func TestPrintForgeSyncPlanShowsEverythingAndTheApplyCommand(t *testing.T) {
	var p ForgeSyncPlan
	if err := json.Unmarshal([]byte(syncReply), &p); err != nil {
		t.Fatal(err)
	}
	hash := strings.Repeat("ab", 32)
	var b strings.Builder
	PrintForgeSyncPlan(&b, p, hash)
	for _, want := range []string{"create agents (write)", "+ members: coder-1, suite-bot", "+ repos: acme/a", "delete old", "acme/a: DEPLOY_KEY", "prn_x", "Plan hash: " + hash, "fleet forge sync --apply --confirm " + hash} {
		if !strings.Contains(b.String(), want) {
			t.Errorf("output lacks %q:\n%s", want, b.String())
		}
	}
}

func TestPrintForgeSyncPlanWithConflictsOffersNoApply(t *testing.T) {
	var p ForgeSyncPlan
	_ = json.Unmarshal([]byte(syncReply), &p)
	p.Conflicts = append(p.Conflicts, struct {
		Team    string `json:"team"`
		Account string `json:"account"`
		Reason  string `json:"reason"`
	}{"agents", "boss", "protected-account-in-derived-team"})
	var b strings.Builder
	PrintForgeSyncPlan(&b, p, strings.Repeat("0", 64))
	if strings.Contains(b.String(), "--apply") || !strings.Contains(b.String(), "boss in agents") {
		t.Errorf("conflicts must be listed and apply withheld:\n%s", b.String())
	}
}
