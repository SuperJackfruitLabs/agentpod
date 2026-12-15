package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/acp"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchattach"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchbridge"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/benchremote"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/config"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/descriptor"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/descriptor/hermes"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/descriptor/profilewriter"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/fleetreport"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/forgeapi"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/forgeapi/nodebroker"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/gateway"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/gitidentity"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/hermeslive"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/mcpproxy"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/otelenv"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/salaam"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/skills"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/stationtoken"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/telemetry"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/terminal"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/turnerror"
	"github.com/rakeshgangwar/agentpod/node-agent/internal/workspacegate"
)

func runCmd() {
	cfg, err := config.Load(config.DefaultPath())
	if err != nil {
		fmt.Fprintln(os.Stderr, "not enrolled; run `agentpod-node enroll` first:", err)
		os.Exit(1)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	otelShutdown, err := telemetry.Setup(ctx, telemetry.FromEnv(version, os.Getenv))
	if err != nil {
		log.Printf("telemetry: disabled: %v", err)
		otelShutdown = func(context.Context) error { return nil }
	}
	defer func() {
		c, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = otelShutdown(c)
	}()
	reconcileUnitOnStart()
	fmt.Println("connecting to", cfg.Hub, "as", cfg.NodeID)

	reg := buildRegistry(cfg)
	workspaces := workspacegate.New()
	mgr := terminal.NewManagerWithWorkspaces(workspaces)
	defer mgr.Shutdown()
	acpMgr := acp.NewManagerWithWorkspaces(workspaces)
	defer acpMgr.Shutdown()

	resolver := gateway.WorkspaceFunc(func(key string) (string, error) {
		d, err := reg.For(key)
		if err != nil {
			return "", err
		}
		stations, err := d.Detect()
		if err != nil {
			return "", fmt.Errorf("workspace resolver: detect: %w", err)
		}
		for _, s := range stations {
			if s.Key == key && s.WorkspacePath != nil {
				return *s.WorkspacePath, nil
			}
		}
		return "", fmt.Errorf("workspace resolver: no workspacePath for key %q", key)
	})

	// lifecycleFn resolves the descriptor for key, checks it implements Lifecycle,
	// then performs stop/start/restart as requested.
	lifecycleFn := gateway.LifecycleFunc(func(key, action string) error {
		d, err := reg.For(key)
		if err != nil {
			return err
		}
		lc, ok := d.(descriptor.Lifecycle)
		if !ok {
			return fmt.Errorf("lifecycle: descriptor for %q does not support lifecycle", key)
		}
		switch action {
		case "stop":
			return lc.Stop(key)
		case "start":
			return lc.Start(key)
		case "restart":
			if err := lc.Stop(key); err != nil {
				return err
			}
			return lc.Start(key)
		default:
			return fmt.Errorf("lifecycle: unknown action %q", action)
		}
	})

	// Where each station's git identity (push key, commit author) lives. The config directory,
	// NOT a workspace — see internal/gitidentity for why.
	gitIdentityRoot := filepath.Dir(config.DefaultPath())
	// forge.api: one stk instance per station (see below). Built first because a spawned terminal
	// or ACP session asks it for the station's own proxy environment.
	instances, forgeAPI, forgeAPIOK := forgeAPIForNode(cfg, os.Getenv, detectedKey(reg))
	// A station's terminal commits as the same author its harness does, and reaches its forge
	// through the station's own stk when it holds a grant.
	// The terminal and file writes are the node owner's to allow (config `terminal`,
	// `fileWrites`): off by default on a root node. What is off is refused here and not advertised.
	access := hostAccessFor(cfg, os.Geteuid() == 0, reg)
	h := gateway.NewHostTerminalHandler(descriptor.NewHandler(reg), resolver, mgr, func(key string) []string {
		add, hosts := instances.EnvForKey(key)
		return forgeapi.WithBrokerEnv(gitidentity.Env(gitIdentityRoot, key), add, hosts...)
	}, access, lifecycleFn)
	if fetch, err := gateway.NewHTTPArtifactFetcher(cfg.Hub, cfg.NodeID, cfg.NodeSecret); err == nil {
		h = gateway.NewSkillManagementHandler(h, gateway.SkillManagementDeps{
			NodeID: cfg.NodeID, Resolve: reg.ManagedSkillWorkspace, Fetch: fetch,
			Workspaces: workspaces,
			// Native placement is separately opt-in. Readiness resolves the exact
			// runtime and checks its process boundary; ApplyPlacementWhenIdle holds
			// the repository lease for the complete filesystem transaction.
			AuthorizeNative: func(ctx context.Context, key, _ string) error {
				if !cfg.NativeSkillActivation {
					return fmt.Errorf("native activation is disabled in this node's operator configuration")
				}
				readiness, err := reg.NativeSkillReadiness(ctx, key)
				if err != nil {
					return err
				}
				if !readiness.Ready {
					return fmt.Errorf("%s", readiness.Reason)
				}
				return nil
			},
			VerifyNative: func(ctx context.Context, key, _ string, names []string) (skills.Observation, error) {
				return reg.NativeSkillLoading(ctx, key, names)
			},
			ReportInventory: func(ctx context.Context, key, _ string) (map[string]string, error) {
				return reg.NativeSkillInventory(ctx, key)
			},
		})
		reg.EnableSkillManagement()
		if cfg.NativeSkillActivation {
			reg.EnableNativeSkillManagement()
		}
	} else {
		fmt.Fprintln(os.Stderr, "skill management unavailable:", err)
	}
	// Console plugin management is its own operator opt-in (#553). The node
	// resolves the profile and probes Hermes itself for every plan and apply.
	if cfg.PluginManagement {
		h = gateway.NewPluginManagementHandler(h, gateway.PluginManagementDeps{
			NodeID: cfg.NodeID, ProfileDir: reg.PluginProfileDir,
			Gate: func(ctx context.Context) hermeslive.Gate {
				probe := hermes.HermesVersion(ctx)
				return hermeslive.CheckHermes(probe.Status, probe.Version, probe.Reason)
			},
		})
		reg.EnablePluginManagement()
	}
	harnessFor := func(key string) (string, error) {
		d, err := reg.For(key)
		if err != nil {
			return "", err
		}
		return d.Harness(), nil
	}
	// The capability list `detect` would report for this key. Asked of the
	// descriptor rather than remembered, for the same reason the hub reads
	// `matrix_id` off a detect: a station's capabilities are a fact about
	// the host right now, and the one matrix.adopt and transcription.apply
	// need — `lifecycle` — is withheld dynamically (descriptor/hermes.go,
	// issue #273).
	capabilitiesFor := gateway.CapabilityLookupFunc(func(key string) ([]string, error) {
		d, err := reg.For(key)
		if err != nil {
			return nil, err
		}
		stations, err := d.Detect()
		if err != nil {
			return nil, fmt.Errorf("capability lookup: detect: %w", err)
		}
		for _, s := range stations {
			if s.Key == key {
				return s.Capabilities, nil
			}
		}
		return nil, fmt.Errorf("capability lookup: no station with key %q", key)
	})
	h = gateway.NewMatrixAdoptHandler(h, gateway.MatrixAdoptDeps{
		Resolver:        resolver,
		HarnessFor:      harnessFor,
		CapabilitiesFor: capabilitiesFor,
		WriterFor: gateway.WriterLookupFunc(func(harness string) (gateway.ProfileWriteFunc, bool) {
			w, ok := profilewriter.WriterFor(harness)
			if !ok {
				return nil, false
			}
			return w.Write, true
		}),
		Fetch:   gateway.NewHTTPCredentialFetcher(cfg.Hub, cfg.NodeID, cfg.NodeSecret),
		Restart: func(key string) error { return lifecycleFn(key, "restart") },
		// The REAL reader, the one a detect uses — not a copy of what was
		// just written. See MatrixIDReadFunc. The domain argument is ignored
		// by the reader (it validates the mxid's shape, not its homeserver),
		// which is why every other call site passes whatever it has.
		ReadIdentity: func(profileDir string) *string {
			return descriptor.MatrixIDFromProfile(profileDir, "")
		},
	})
	// transcription.apply: the hub's resolved voice-note setting, written into
	// a harness-mode Hermes profile's own STT config. Same shape as
	// matrix.adopt above — the key is fetched over HTTP with this node's
	// credential, never carried in the broker frame — but a station without
	// "lifecycle" (#273) is still written, just not restarted.
	h = gateway.NewTranscriptionApplyHandler(h, gateway.TranscriptionApplyDeps{
		Resolver:        resolver,
		HarnessFor:      harnessFor,
		CapabilitiesFor: capabilitiesFor,
		Fetch:           gateway.NewHTTPTranscriptionFetcher(cfg.Hub, cfg.NodeID, cfg.NodeSecret),
		Write:           hermes.WriteHermesTranscription,
		Restart:         func(key string) error { return lifecycleFn(key, "restart") },
	})
	// speech.apply: the hub's resolved spoken-reply setting (speech service,
	// voice, when to speak), written into a harness-mode Hermes profile's own
	// TTS config — a harness-mode agent is its own Matrix client and speaks
	// for itself. Same seams and the same restart path as transcription.apply
	// (the station's unit, via lifecycle — never a second gateway, #589).
	h = gateway.NewSpeechApplyHandler(h, gateway.SpeechApplyDeps{
		Resolver:        resolver,
		HarnessFor:      harnessFor,
		CapabilitiesFor: capabilitiesFor,
		Fetch:           gateway.NewHTTPSpeechFetcher(cfg.Hub, cfg.NodeID, cfg.NodeSecret),
		Write:           hermes.WriteHermesSpeech,
		Restart:         func(key string) error { return lifecycleFn(key, "restart") },
	})
	// matrix.avatar.set: a workspace image as a harness-mode station's Matrix
	// avatar, uploaded with the profile's own login — the hub's appservice
	// cannot act for that identity, and the token never leaves this node.
	h = gateway.NewMatrixAvatarHandler(h, gateway.MatrixAvatarDeps{
		HarnessFor: harnessFor,
		Resolver:   resolver,
		ReadFile: func(key, path string, maxBytes int64) ([]byte, bool, error) {
			d, err := reg.For(key)
			if err != nil {
				return nil, false, err
			}
			// The guarded read the file browser uses: no denied, private or out-of-root file
			// becomes an agent's picture.
			return descriptor.GuardedReadFile(d, key, path, maxBytes)
		},
		Login: func(profileDir string) (gateway.MatrixLogin, error) {
			c, err := descriptor.MatrixCredentialsFromEnv(profileDir)
			return gateway.MatrixLogin(c), err
		},
	})
	h = gateway.NewChangesetHandler(h, resolver)
	// git.identity.ensure: the public half of a station's push key, generated on first ask, and
	// the author its commits are by.
	h = gateway.NewGitIdentityHandler(h, gitIdentityRoot)
	// bench.identity.ensure and bench.remote.attach|detach|status: a Hermes station works in a
	// remote bench through the bench's SSH door. The key, certificate and journal live in the
	// config directory beside the git identities; the host key is pinned in the known_hosts file
	// ssh itself names for the bench (this node runs the station's ACP sessions as its own user).
	// Neither verb restarts the gateway.
	benchAttach := benchattach.Manager{
		Root:       gitIdentityRoot,
		KnownHosts: benchattach.SSHKnownHosts,
		Terminal:   hermes.HermesTerminal{},
		Profile:    resolver.Workspace,
	}
	h = benchattach.NewHandler(h, benchattach.HandlerDeps{Root: gitIdentityRoot, Manager: benchAttach, HarnessFor: harnessFor})
	// A remote bench session whose Hermes SSH socket would pass the sun_path limit gets a short temp
	// dir of its own under the node user's home, removed with its process; what a previous run left
	// is swept here, before any session opens. Every other ACP session is launched unchanged.
	scopeBenchSessions(acpMgr, benchAttach)
	// An attachment whose certificate expired is taken back without waiting for the hub.
	go benchAttach.RunSweep(ctx, time.Minute)
	// forge.api: one stk instance per station, created lazily at the first deliver or status for
	// a station and routed by the frame's stationId. The capability is advertised only while the
	// probe below says stk is usable; the verbs are registered regardless and answer an error
	// naming the reason when it is not.
	// Frames with target "node-broker" (per-agent tokens for the node's single broker) go to the
	// registered node broker instead, which `apn forge-api node-broker register` records.
	h = gateway.NewForgeAPIHandler(h, forgeAPI)
	h = nodebroker.NewHandler(h, newNodeBrokerService(os.Getenv))
	// A service the operator removed from the shared base policy while the node was down leaves
	// every station's policy, credential forgotten, as soon as the node is up.
	go instances.RefreshShared(ctx)
	// "forge.api" is a STATION capability (the hub gates on what detect reports per station, and
	// drops unknown node-level ones from hello), so it rides on DetectAll. The probe runs in
	// Extras.Prepare on every (re)connect; detect only reads its last answer.
	forgeProbe := newForgeAPIProbe()
	if forgeAPIOK {
		reg.SetForgeAPIProbe(forgeProbe.Available)
	}
	h = gateway.NewPostureHandler(h, func() int { return len(reg.DetectAll()) })
	// A station with a provisioned git identity gets GIT_SSH_COMMAND — and GIT_AUTHOR_* /
	// GIT_COMMITTER_* once the hub has sent its author — in its harness's environment.
	// This is what makes the key do anything: without it the key is on disk, the account is on
	// forge, and `git push` still uses whatever ssh would have used anyway.
	mcpProxy, proxy, proxyStop := startMCPProxy(cfg, reg, gitIdentityRoot)
	defer proxyStop()
	// A station that holds a forge grant also gets its own stk instance's proxy and CA variables
	// and the placeholders of its grants (forgeapi.WithBrokerCommand): its forge traffic goes
	// through the broker, and only through its own.
	h = gateway.NewACPHandlerWithMCPProxy(h, acpMgr, gateway.ACPCommandFunc(forgeapi.WithBrokerCommand(
		forgeapi.CommandFunc(gitidentity.WithSSHCommand(
			gitIdentityRoot,
			descriptor.NewCapabilityHandler(reg).ACPCommand,
		)),
		instances.EnvForKey,
		instances.NoteBlocked,
	)), mcpProxy)
	var salaamClient *salaam.Client
	if cfg.SalaamStateDir != "" && cfg.SalaamWorkspace != "" {
		salaamClient = &salaam.Client{State: cfg.SalaamStateDir, NodeID: cfg.NodeID, Workspace: cfg.SalaamWorkspace}
		if proxy != nil {
			salaamClient.BindMCP = proxy.BindIdentity
		}
		if cfg.SalaamManifest != "" || cfg.SalaamNodeBinary != "" {
			salaamClient.Runtime = &salaam.Runtime{Node: cfg.SalaamNodeBinary, CLI: cfg.SalaamBinary, Manifest: cfg.SalaamManifest, State: cfg.SalaamStateDir, Workspace: cfg.SalaamWorkspace, NodeID: cfg.NodeID}
		}
	}
	h = gateway.NewSalaamHandler(h, salaamClient)
	h, closeCheckpoint := checkpointCoordinatorHandler(h, cfg)
	defer closeCheckpoint()
	// The daemon's otel.env comes from its own cgroup (otelenv.DaemonPath), not from uid: a
	// system unit with User= still reads the system file, and a node that is not the
	// systemd service at all (container, `apn run`) answers unsupported instead of exiting.
	if proxy != nil {
		// mcp.proxy.status|set|rotate: which stations the proxy serves, changed without a restart
		// and written back to `mcpProxy.stations` so it survives one (fleet mcp-proxy).
		h = gateway.NewMCPProxyManageHandler(h, proxy, func(stations []string) error {
			return config.SetMCPProxyStations(config.DefaultPath(), stations)
		})
	}
	h = gateway.NewTelemetryHandler(h, otelenv.DaemonPath, daemonUnitChecker())
	h = gateway.NewUpdateHandler(h, version)
	startStationTokens(ctx, cfg)
	extras := startIntakes(ctx)
	extras.Prepare = func(ctx context.Context) {
		if forgeAPIOK {
			forgeProbe.Refresh(ctx)
		}
	}
	if mcpProxy != nil {
		extras.Capabilities = append(extras.Capabilities, "mcp.proxy", "mcp.proxy.manage")
	}
	// bench.registry.status|set|remove: the hub's `fleet bench stage` and `fleet bench doctor`.
	// Answered whether or not a registry is pinned, so the hub can tell "no registry here"
	// from "this node predates the verbs".
	// bench.reclaim: the hub reclaims a settled card's bench (answered "unavailable" with no registry).
	// bench.remote.credential: a remote-v1 profile's attach and finish (certificates from benchd for
	// the leases this node holds); answered like every coordinator operation, refused with no registry.
	extras.Capabilities = append(extras.Capabilities, benchbridge.ManageCapability, benchbridge.ReclaimCapability, benchremote.Capability)
	// bench.remote.discard: a remote-v1 profile's discard (SuperBench returns a dirty workspace to its last
	// checkpoint and keeps what it removed; a SuperBench without it answers unsupported, and the hub keeps
	// its earlier path). bench.remote.checks-only: a checks-only stage's own copy of the card's bench.
	extras.Capabilities = append(extras.Capabilities, benchremote.DiscardCapability, benchremote.CopyCapability)
	// bench.registry.principal: a registry profile names its stage's agent principal, which the node passes
	// to benchd as agent_principal when benchd advertises it.
	extras.Capabilities = append(extras.Capabilities, benchbridge.PrincipalCapability)
	// bench.watch: bench.watch|unwatch relay a person's watcher certificate for a card's bench.
	// Only a node with a bench registry pinned serves benches, so only it says so.
	if cfg.ProposedCheckpointRegistry != "" {
		extras.Capabilities = append(extras.Capabilities, benchbridge.WatchCapability)
	}
	// bench.remote.attach: this node can point a Hermes station at a remote bench.
	extras.Capabilities = append(extras.Capabilities, benchattach.AttachCapability)
	// bench.remote.preflight: `fleet bench doctor` checks the station's Hermes before a remote stage.
	extras.Capabilities = append(extras.Capabilities, benchattach.PreflightCapability)
	// RunWith returns only when ctx is done; shutdown is not an error worth reporting.
	_ = gateway.RunWith(ctx, cfg, h, version, func() []gateway.HealthReport {
		return gatherHealthReports(reg)
	}, extras)
}

// scopeBenchSessions sweeps the short temp dirs a previous run left, then gives every later ACP
// start benchattach's launch scope (internal/benchattach/shorttemp.go).
func scopeBenchSessions(mgr *acp.Manager, attach benchattach.Manager) {
	attach.SweepShortTemp()
	mgr.SetLaunchScope(attach.ACPScope)
}

// startMCPProxy runs the loopback MCP proxy for the stations `mcpProxy.stations` names, and
// returns how a session finds its servers — nil (and no "mcp.proxy" capability) when it failed to
// start. It runs with no stations too, so `fleet mcp-proxy enable` can add one without a restart.
// Its secrets and port persist in stateDir (mcpproxy.StateFileName, 0600), so a session kept open
// across a node restart keeps working. Not essential: a node whose proxy cannot start runs as
// before, and its sessions get no proxied servers and prompts that name none of their tools.
func startMCPProxy(cfg config.Config, reg *descriptor.Registry, stateDir string) (gateway.MCPProxyFunc, *mcpproxy.Proxy, func()) {
	noop := func() {}
	var stations []string
	lib := ""
	if cfg.MCPProxy != nil {
		stations = cfg.MCPProxy.Stations
		lib = strings.TrimSpace(cfg.MCPProxy.SuperlibraryURL)
	}
	if lib == "" {
		lib = mcpproxy.DefaultSuperlibraryURL
	}
	p, err := mcpproxy.Start(mcpproxy.Config{
		Stations:        stations,
		HubURL:          strings.TrimRight(cfg.Hub, "/") + "/mcp",
		SuperlibraryURL: lib,
		Tokens:          &stationtoken.Source{Hub: cfg.Hub, NodeID: cfg.NodeID, NodeSecret: cfg.NodeSecret},
		StatePath:       filepath.Join(stateDir, mcpproxy.StateFileName),
	})
	if err != nil {
		log.Printf("mcp proxy disabled: %v", err)
		return nil, nil, noop
	}
	log.Printf("mcp proxy: serving %d station(s) on loopback", len(p.Stations()))
	return func(stationID, key string) []mcpproxy.Server {
		d, err := reg.For(key)
		if err != nil {
			return nil
		}
		return p.ServersForHarness(stationID, d.Harness())
	}, p, func() { _ = p.Close() }
}

// startIntakes opens the sockets harness plugins report into. Both feed one
// outbox to the hub; neither is essential, and a node that cannot open one
// runs as before without advertising it.
func startIntakes(ctx context.Context) gateway.Extras {
	outbox := make(chan []byte, 64)
	extras := gateway.Extras{Outbox: outbox}
	if startTurnErrorIntake(ctx, outbox) {
		extras.Capabilities = append(extras.Capabilities, "turn.errors")
	}
	if startFleetIntake(ctx, outbox) {
		extras.Capabilities = append(extras.Capabilities, "fleet.reports")
	}
	return extras
}

// startStationTokens keeps each configured station's hub token fresh on disk.
//
// Off unless the operator named stations in `stationTokens`: a credential that reaches
// another plane is not something every station should silently acquire. Its own goroutine,
// independent of the gateway connection, because an agent's ability to reach a work plane
// must not depend on the node's websocket to the hub being up at that moment — the token on
// disk is still valid for minutes after the connection drops.
func startStationTokens(ctx context.Context, cfg config.Config) {
	if len(cfg.StationTokens) == 0 {
		return
	}
	wants := make([]stationtoken.Want, 0, len(cfg.StationTokens))
	for _, w := range cfg.StationTokens {
		if strings.TrimSpace(w.StationID) == "" || strings.TrimSpace(w.Path) == "" {
			// Named but incomplete is a configuration mistake, and a silent skip would look
			// to the agent exactly like a token nobody configured.
			log.Printf("station token: skipping entry with an empty stationId or path")
			continue
		}
		wants = append(wants, stationtoken.Want{StationID: w.StationID, Path: w.Path})
	}
	if len(wants) == 0 {
		return
	}
	k := &stationtoken.Keeper{Hub: cfg.Hub, NodeID: cfg.NodeID, NodeSecret: cfg.NodeSecret, Wants: wants}
	go k.Run(ctx)
	log.Printf("station tokens: keeping %d fresh", len(wants))
}

// startTurnErrorIntake opens the socket harness plugins report failed turns
// on (OpenClaw and Pi drop them over ACP). It is not essential: a node that
// cannot open it runs as before, and does not advertise "turn.errors", so
// nothing tells a plugin installer this node can take reports.
func startTurnErrorIntake(ctx context.Context, outbox chan []byte) bool {
	path, err := turnerror.DefaultSocketPath()
	if err != nil {
		log.Printf("turn-error intake disabled: %v", err)
		return false
	}
	intake, err := turnerror.Listen(path, outbox)
	if err != nil {
		log.Printf("turn-error intake disabled: %v", err)
		return false
	}
	go func() {
		intake.Serve(ctx)
	}()
	log.Printf("turn-error intake listening on %s", path)
	return true
}

// startFleetIntake opens the socket an agent's own plugin reports its turns
// on (Hermes's agentpod-live), for the hub's fleet Live Activity. Its frames
// reach the outbox through fleetreport.Forward, which leaves half of it for
// turn errors.
func startFleetIntake(ctx context.Context, outbox chan []byte) bool {
	path, err := fleetreport.DefaultSocketPath()
	if err != nil {
		log.Printf("fleet intake disabled: %v", err)
		return false
	}
	fleet := make(chan []byte, 128)
	intake, err := fleetreport.Listen(path, fleet)
	if err != nil {
		log.Printf("fleet intake disabled: %v", err)
		return false
	}
	go intake.Serve(ctx)
	go fleetreport.Forward(ctx, fleet, outbox)
	log.Printf("fleet intake listening on %s", path)
	return true
}

// gatherHealthReports enumerates all detected stations and collects a
// point-in-time health snapshot for each one. Called by the gateway health
// ticker (~30 s).
//
// The station list is detected ONCE and each station is then passed whole to
// descriptor.HealthOf. Resolving health by key instead (d.Health(s.Key)) makes
// every station re-run its descriptor's Detect, so a sweep of N stations costs
// N+N² host scans — 702 git processes per tick on a 26-project host, which is
// what pinned a real node's CPU. See descriptor.HealthForStation.
func gatherHealthReports(reg *descriptor.Registry) []gateway.HealthReport {
	stations := reg.DetectAll()
	reports := make([]gateway.HealthReport, 0, len(stations))
	for _, s := range stations {
		d, err := reg.For(s.Key)
		if err != nil {
			reports = append(reports, gateway.HealthReport{Key: s.Key, OK: false})
			continue
		}
		h, err := descriptor.HealthOf(d, s)
		if err != nil {
			reports = append(reports, gateway.HealthReport{Key: s.Key, OK: false})
			continue
		}
		reports = append(reports, gateway.HealthReport{
			Key:       s.Key,
			OK:        true,
			Running:   h.Running,
			PID:       h.PID,
			CPUPct:    h.CpuPct,
			MemBytes:  h.MemBytes,
			UptimeSec: h.UptimeSec,
			Note:      h.Note,
		})
	}
	return reports
}
