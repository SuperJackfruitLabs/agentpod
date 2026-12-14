package nodebroker

import "github.com/rakeshgangwar/agentpod/node-agent/internal/forgeapi"

// The node-broker frames of forge.api (packages/contract/src/forge-api.ts with `target:
// "node-broker"`; the fixtures are nodeBrokerParams in packages/contract/fixtures/forge-api/frames.json).
// They name a principal and no station, and are decoded strictly: a field the contract does not
// have (a `token`, a `stationId`) is refused, never ignored.

type DeliverParams struct {
	Target       string           `json:"target"`
	Principal    string           `json:"principal"`
	GrantID      string           `json:"grantId"`
	Provider     string           `json:"provider"`
	Instance     string           `json:"instance"`
	Mode         string           `json:"mode"`
	ServiceName  string           `json:"serviceName"`
	Repositories []string         `json:"repositories"`
	Preset       string           `json:"preset"`
	Rules        []map[string]any `json:"rules"`
	AllowGraphql bool             `json:"allowGraphql"`
	Sealed       forgeapi.Sealed  `json:"sealed"`
	ExpectLogin  string           `json:"expectLogin"`
}

type PolicyParams struct {
	Target       string           `json:"target"`
	Principal    string           `json:"principal,omitempty"`
	GrantID      string           `json:"grantId"`
	Preset       string           `json:"preset"`
	Rules        []map[string]any `json:"rules"`
	AllowGraphql bool             `json:"allowGraphql"`
}

type VerifyParams struct {
	Target      string `json:"target"`
	Principal   string `json:"principal"`
	GrantID     string `json:"grantId"`
	ExpectLogin string `json:"expectLogin"`
}

type RevokeParams struct {
	Target    string `json:"target"`
	Principal string `json:"principal"`
	GrantID   string `json:"grantId"`
}

type StatusParams struct {
	Target string `json:"target"`
}
