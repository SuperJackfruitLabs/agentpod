package fleetcli

import (
	"testing"
)

// The unit state of the node's systemd service rides along on each row. A restart
// only applies the configured endpoint when the unit is not drifted/errored, so the
// "(running X until restart)" hint is suppressed for those.
func TestTelemetryRowDetailUnitRendering(t *testing.T) {
	on := true
	str := func(s string) *string { return &s }
	foxtrot := func(unit *string, detail string) TelemetryRow {
		return TelemetryRow{Enabled: &on, Endpoint: "http://delta:4318", Effective: str(""), Unit: unit, UnitDetail: detail}
	}
	cases := []struct {
		name string
		row  TelemetryRow
		want string
	}{
		{"old node, no unit", foxtrot(nil, ""), "enabled http://delta:4318 (running off until restart)"},
		{"current", foxtrot(str("current"), ""), "enabled http://delta:4318 (running off until restart) unit: current"},
		{"reconciled", foxtrot(str("reconciled"), ""), "enabled http://delta:4318 (running off until restart) unit: reconciled"},
		{"stale", foxtrot(str("stale"), ""), "enabled http://delta:4318 (running off until restart) unit: stale (re-rendered on next set or restart)"},
		{"drifted", foxtrot(str("drifted"), ""), "enabled http://delta:4318 unit: drifted (manual edits)"},
		{"error with detail", foxtrot(str("error"), "daemon-reload failed"), "enabled http://delta:4318 unit: error: daemon-reload failed"},
		{"error without detail", foxtrot(str("error"), ""), "enabled http://delta:4318 unit: error"},
		{"n/a", foxtrot(str("n/a"), ""), "enabled http://delta:4318 (running off until restart) unit: n/a"},
	}
	for _, c := range cases {
		if got := c.row.Detail(); got != c.want {
			t.Errorf("%s: detail() = %q, want %q", c.name, got, c.want)
		}
	}
}
