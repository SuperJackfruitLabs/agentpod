package fleetcli

import (
	"fmt"
	"io"
	"strings"
)

// ForgeSyncPlan is the hub's plan for the forge fence (GET /api/forge/sync), as the CLI reads it.
type ForgeSyncPlan struct {
	Teams []struct {
		Name          string   `json:"name"`
		Permission    string   `json:"permission"`
		Create        bool     `json:"create"`
		AddMembers    []string `json:"addMembers"`
		RemoveMembers []string `json:"removeMembers"`
		AddRepos      []string `json:"addRepos"`
		RemoveRepos   []string `json:"removeRepos"`
		SetIncludes   *bool    `json:"setIncludesAll"`
		SetPermission string   `json:"setPermission"`
	} `json:"teams"`
	Legacy []struct {
		Team         string   `json:"team"`
		Permission   string   `json:"permission"`
		Repos        []string `json:"repos"`
		AgentMembers []string `json:"agentMembers"`
		OtherMembers []string `json:"otherMembers"`
		Action       string   `json:"action"`
	} `json:"legacy"`
	SecretsReadableByPRs []struct {
		Repo  string   `json:"repo"`
		Names []string `json:"names"`
	} `json:"secretsReadableByPRs"`
	Unmapped  []string `json:"unmapped"`
	Conflicts []struct {
		Team    string `json:"team"`
		Account string `json:"account"`
		Reason  string `json:"reason"`
	} `json:"conflicts"`
	Protections []struct {
		Repo string `json:"repo"`
		Rule string `json:"rule"`
	} `json:"protections"`
}

func list(w io.Writer, label string, items []string, sign string) {
	if len(items) > 0 {
		fmt.Fprintf(w, "    %s %s: %s\n", sign, label, strings.Join(items, ", "))
	}
}

// reach says what a legacy team grants: its permission on its repositories.
func reach(permission string, repos []string) string {
	if permission == "" {
		permission = "access"
	}
	if len(repos) == 0 {
		return permission + " on no repositories"
	}
	return permission + " on " + strings.Join(repos, ", ")
}

// PrintForgeSyncPlan prints the plan readably, then the hash and how to apply it.
func PrintForgeSyncPlan(w io.Writer, p ForgeSyncPlan, hash string) {
	// Conflicts alone are not a match: the hub refuses to apply until they are resolved.
	empty := len(p.Teams) == 0 && len(p.Legacy) == 0 && len(p.Conflicts) == 0 && len(p.Protections) == 0
	if empty {
		fmt.Fprintln(w, "Derived teams: the forge already matches the access grants.")
	} else {
		fmt.Fprintln(w, "Derived teams:")
	}
	for _, t := range p.Teams {
		verb := "update"
		if t.Create {
			verb = "create"
		}
		fmt.Fprintf(w, "  %s %s (%s)\n", verb, t.Name, t.Permission)
		if t.SetPermission != "" {
			fmt.Fprintf(w, "    ~ permission: %s\n", t.SetPermission)
		}
		if t.SetIncludes != nil {
			fmt.Fprintln(w, "    ~ includes all repositories: off")
		}
		list(w, "members", t.AddMembers, "+")
		list(w, "repos", t.AddRepos, "+")
		list(w, "members", t.RemoveMembers, "-")
		list(w, "repos", t.RemoveRepos, "-")
	}
	if len(p.Protections) > 0 {
		fmt.Fprintln(w, "Card branch protection (the forge refuses force-push and deletion):")
		for _, pr := range p.Protections {
			fmt.Fprintf(w, "  protect %s on %s\n", pr.Rule, pr.Repo)
		}
	}
	if len(p.Legacy) > 0 {
		fmt.Fprintln(w, "Legacy teams:")
		for _, l := range p.Legacy {
			if l.Action == "delete" {
				fmt.Fprintf(w, "  delete %s (agent members only: %s; it gives %s)\n", l.Team, strings.Join(l.AgentMembers, ", "), reach(l.Permission, l.Repos))
			} else {
				fmt.Fprintf(w, "  remove agents from %s: %s (kept: %s; they lose %s)\n", l.Team, strings.Join(l.AgentMembers, ", "), strings.Join(l.OtherMembers, ", "), reach(l.Permission, l.Repos))
			}
		}
	}
	if len(p.Conflicts) > 0 {
		fmt.Fprintln(w, "Conflicts (the hub will refuse to apply until these are resolved):")
		for _, c := range p.Conflicts {
			fmt.Fprintf(w, "  %s in %s: %s\n", c.Account, c.Team, c.Reason)
		}
	}
	if len(p.SecretsReadableByPRs) > 0 {
		fmt.Fprintln(w, "Actions secrets on repos agents may propose to (readable by a pull request's workflow):")
		for _, s := range p.SecretsReadableByPRs {
			fmt.Fprintf(w, "  %s: %s\n", s.Repo, strings.Join(s.Names, ", "))
		}
	}
	if len(p.Unmapped) > 0 {
		fmt.Fprintf(w, "Agents with forge grants but no forge account: %s\n", strings.Join(p.Unmapped, ", "))
	}
	fmt.Fprintf(w, "\nPlan hash: %s\n", hash)
	if !empty && len(p.Conflicts) == 0 {
		fmt.Fprintf(w, "Apply it with: fleet forge sync --apply --confirm %s\n", hash)
	}
}
