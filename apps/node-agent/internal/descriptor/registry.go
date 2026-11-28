package descriptor

import (
	"fmt"
	"path/filepath"
	"sort"
	"strings"
)

// Registry maps harness names to Descriptor implementations.
type Registry struct {
	descriptors           map[string]Descriptor
	skillManagement       bool
	nativeSkillManagement bool
	pluginManagement      bool
	configManagement      bool
	// withheld are capabilities the node's owner has turned off (WithholdCapability).
	withheld map[string]bool
	// forgeAPIUsable reports whether stk is usable right now; nil means forge.api is never advertised.
	forgeAPIUsable func() bool
}

// NewRegistry returns an empty Registry.
func NewRegistry() *Registry {
	return &Registry{descriptors: make(map[string]Descriptor)}
}

// Register adds d to the registry keyed by d.Harness(). Replaces any existing
// entry for the same harness.
func (r *Registry) Register(d Descriptor) {
	r.descriptors[d.Harness()] = d
}

// Harnesses lists the registered harness names, sorted.
func (r *Registry) Harnesses() []string {
	out := make([]string, 0, len(r.descriptors))
	for n := range r.descriptors {
		out = append(out, n)
	}
	sort.Strings(out)
	return out
}

// DetectAll aggregates station discovery across all registered descriptors.
// Errors from individual descriptors are silently skipped so a single broken
// harness does not prevent others from reporting their stations.
func (r *Registry) DetectAll() []Station {
	var all []Station
	// Asked once per detect, not per station, and it must be cheap (it reads the last probe result).
	forgeAPI := r.forgeAPIUsable != nil && r.forgeAPIUsable()
	for _, d := range r.descriptors {
		stations, err := d.Detect()
		if err == nil {
			_, managed := d.(SkillManagementProvider)
			_, native := d.(NativeSkillReadinessProvider)
			cm, configurable := d.(ConfigManager)
			if configurable && len(cm.ConfigSettings()) == 0 {
				configurable = false
			}
			for _, station := range stations {
				if r.skillManagement && managed && station.WorkspacePath != nil && filepath.IsAbs(*station.WorkspacePath) {
					station.Capabilities = append(append([]string(nil), station.Capabilities...), "skills.manage")
				}
				if r.nativeSkillManagement && managed && native && station.WorkspacePath != nil && filepath.IsAbs(*station.WorkspacePath) {
					station.Capabilities = append(append([]string(nil), station.Capabilities...), "skills.native")
				}
				if r.pluginManagement && d.Harness() == PluginManagementHarness && station.WorkspacePath != nil && filepath.IsAbs(*station.WorkspacePath) {
					station.Capabilities = append(append([]string(nil), station.Capabilities...), "plugins.manage")
				}
				if r.configManagement && configurable && !IsCompositeRoot(station) && station.WorkspacePath != nil && filepath.IsAbs(*station.WorkspacePath) {
					station.Capabilities = append(append([]string(nil), station.Capabilities...), "config.manage")
				}
				if forgeAPI {
					station.Capabilities = append(append([]string(nil), station.Capabilities...), "forge.api")
				}
				station.Capabilities = r.withhold(station.Capabilities)
				all = append(all, station)
			}
		}
	}
	return all
}

// WithholdCapability stops detect from advertising name on any station. Called at startup for
// what the node's owner has turned off ("terminal", "fs.write"), so the hub refuses the call
// and the console does not offer it, instead of the node refusing it one request at a time.
func (r *Registry) WithholdCapability(name string) {
	if r.withheld == nil {
		r.withheld = map[string]bool{}
	}
	r.withheld[name] = true
}

// withhold returns caps without the withheld ones, never changing the slice it was given.
func (r *Registry) withhold(caps []string) []string {
	if len(r.withheld) == 0 {
		return caps
	}
	out := make([]string, 0, len(caps))
	for _, c := range caps {
		if !r.withheld[c] {
			out = append(out, c)
		}
	}
	return out
}

// IsCompositeRoot reports whether station stands for a GROUP of stations rather
// than for a configuration document of its own.
//
// A composite root (Hermes's "hermes", OpenClaw's equivalent) carries the
// harness HOME as its workspace path, which is nobody's profile. `config.manage`
// must not be advertised on it: `ObserveConfig` refuses the root by name, and a
// station advertising a capability its own node then refuses is read by the hub
// as a station it could not reach — which labels every declared setting on a
// perfectly readable document `unreadable`, for every Hermes host in the fleet,
// on the ordinary fleet-level declaration.
//
// Parentless AND composite, not composite alone: Hermes and OpenClaw give their
// PROFILE stations Kind "composite" as well, and those profiles are exactly the
// stations whose document this feature reads. Only the root has no parent.
func IsCompositeRoot(s Station) bool {
	return s.Kind == "composite" && s.ParentKey == nil
}

// EnableNativeSkillManagement is called only when the daemon's operator
// configuration explicitly permits native placement. Per-station readiness is
// rechecked during the mutation itself; detection only advertises that the
// harness has a native-readiness implementation.
func (r *Registry) EnableNativeSkillManagement() { r.nativeSkillManagement = true }

// EnableConfigManagement is called at startup only when the node's operator
// configuration permits reading managed settings. Detection then advertises
// config.manage on stations whose descriptor implements ConfigManager.
func (r *Registry) EnableConfigManagement() { r.configManagement = true }

// SetForgeAPIProbe makes detect advertise "forge.api" on every station while usable() is true.
// The hub gates forge access on the station's capabilities, so this is where the capability
// lives; usable must be a cheap read of the last probe, never a probe itself.
func (r *Registry) SetForgeAPIProbe(usable func() bool) { r.forgeAPIUsable = usable }

// For resolves the Descriptor responsible for key.
//
// Keys follow the form "<harness>:<id>" (e.g. "hermes:coder-kai"). A bare
// harness name (e.g. "hermes") is also accepted. The harness segment is
// extracted as everything before the first ':'.
func (r *Registry) For(key string) (Descriptor, error) {
	harness := key
	if idx := strings.Index(key, ":"); idx >= 0 {
		harness = key[:idx]
	}
	d, ok := r.descriptors[harness]
	if !ok {
		return nil, fmt.Errorf("descriptor: no harness registered for %q (key=%q)", harness, key)
	}
	return d, nil
}
