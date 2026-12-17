import { Hono } from 'hono';
import { corsMiddleware } from './middleware/cors.ts';
import { edgeSafeStatus } from './middleware/edge-safe-status.ts';
import { logger } from 'hono/logger';
import { redactUrlSecrets } from './utils/redact-url-secrets.ts';
import { config } from './config.ts';
import { validateConfig } from './validate-config.ts';
import { describeDatabase } from './utils/describe-database.ts';
import { connectionString, initDatabase } from './db/drizzle.ts';
import { holdHubRunningLock } from './db/hub-running-lock.ts';
import { resetOrphanedOnlineNodes } from './services/nodes/index.ts';
import { reconcileHubOperators } from './services/hub/index.ts';
import { learnHubHomeOrg } from './auth/org-plane/hub-home-org.ts';
import { authMiddleware } from './auth/middleware.ts';
import { orgPlaneOutageBody } from './auth/caller-authority.ts';
// A human at a terminal exchanging a device credential for a short-lived token
import { securityHeadersMiddleware } from './middleware/security-headers.ts';
import { rateLimitMiddleware } from './middleware/rate-limit.ts';
import { csrfMiddleware } from './middleware/csrf.ts';
import { createSuperpipelinePushRoutes } from './routes/superpipeline-push.ts';
import { createSuperpipelineEventsRoutes } from './routes/superpipeline-events';
import { projectGate, projectionForGate, tenantForBoard } from './services/board-chat/index.ts';
import { reconcileBoardGates } from './services/board-chat/index.ts';
import { matrixIdsForBoardHumans } from './services/board-chat/index.ts';
import { boardProjectionDeps, joinWake, withJoinWake } from './services/board-chat/index.ts';
import { startGateSweeper } from './services/board-chat/index.ts';
import { startElicitationSweeper } from './services/board-chat/index.ts';
import { projectElicitation, postedElicitationsAwaitingOutcome } from './services/board-chat/index.ts';
import { projectDelivery } from './services/board-chat/index.ts';
import { projectAttention, reconcileBoardAttention, recordedAttention } from './services/board-chat/index.ts';
import { relayTokenForBoard } from './services/board-chat/index.ts';
import { retryEscalationReposts } from './services/board-chat/index.ts';
import { startMovedBoardNotices } from './services/board-chat/index.ts';
import { createLogger } from './utils/logger.ts';
import { healthRoutes } from './routes/health.ts';
// Node gateway WebSocket routes
import { gatewayRoutes } from './routes/gateway.ts';
// Shared Bun WebSocket handler (terminal + gateway share one instance)
import { websocket } from './ws.ts';
// Admin routes
import { adminRouter } from './routes/admin.ts';
import { meRoutes } from './routes/me.ts';
// Cloudflare webhook integration
import { cloudflareWebhookRoutes } from './routes/cloudflare-webhook.ts';
// Node fleet enrollment & registry
import { nodeEnrollRoutes, nodeRoutes } from './routes/nodes.ts';
import { createOrgPlaneDiscoveryRoutes } from './routes/org-plane-discovery.ts';
import { retiredIssuerRoutes } from './auth/org-plane/retired.ts';
// Fleet aggregate read (Overview home — control-plane P1)
import { fleetRoutes } from './routes/fleet.ts';
// GET /api/fleet/dispatchable — the agents a hub token may dispatch (see below)
import { dispatchableRoutes } from './routes/fleet-dispatchable.ts';
// GET /api/evidence/* — superwitness's reads (contract C5), a hub JWT verified by the route
import { evidenceRoutes } from './routes/evidence.ts';
import { enrollmentTokenRoutes } from './routes/enrollment-tokens.ts';
// Runtime provisioning routes
import { runtimeRoutes } from './routes/runtimes.ts';
// Station routes (detect, adopt, list, unadopt)
import { stationRoutes } from './routes/stations.ts';
// A node exchanging its credential for a station-scoped agent token
import { stationTokenRoutes } from './routes/station-token.ts';
import { checkpointCurrentRoutes } from './routes/checkpoint-current.ts';
// A node redeeming a human's authorization for a station's Matrix credential
import { stationMatrixCredentialRoutesFor } from './routes/station-matrix-credential.ts';
import { createStationGitIdentityRoutes } from './routes/station-git-identity.ts';
import { createStationForgeApiRoutes } from './routes/station-forge-api.ts';
import { createForgeSyncRoutes, forgeSyncSettings } from './routes/forge-sync.ts';
import { existingTenantForOrg } from './auth/org-plane/tenant.ts';
import { hubHomeOrg } from './auth/org-plane/hub-home-org.ts';
import { orgPlaneClient } from './auth/org-plane/client.ts';
import { createAgentApprovalRuleRoutes } from './routes/agent-approval-rules.ts';
import { createMcpProxyRoutes } from './routes/mcp-proxy.ts';
import { configureGitAuthorSync } from './services/forge/index.ts';
import { configureForgeApiReconcile, forgeApiServiceDeps, principalGrantsFromEnv } from './services/forge-api/index.ts';
// A node reading its station's voice-note setting (transcription.apply)
import { createNodeTranscriptionRoutes } from './routes/station-transcription-node.ts';
// ... and its spoken-reply setting (speech.apply)
import { createNodeSpeechRoutes } from './routes/station-speech-node.ts';
import { purposeRoutes } from './routes/purpose.ts';
import { stationTranscriptionRoutes } from './routes/transcription-settings.ts';
import { speechVoicesRoutes, stationSpeechRoutes } from './routes/speech-settings.ts';
// A workspace image as a station's Matrix avatar (matrix.avatar.set, or the appservice)
import { stationAvatarRoutes, avatarBridgeFrom } from './routes/station-avatar.ts';
// Station terminal WebSocket bridge (fleet console ↔ node PTY)
import { stationTerminalRoutes } from './routes/station-terminal.ts';
// Station activity endpoint (audit log, fleet console)
import { stationActivityRoutes } from './routes/station-activity.ts';
// Fleet-wide activity log (all stations for the authenticated user)
import { fleetActivityRoutes } from './routes/activity-fleet.ts';
// Station write routes (fs.write/mkdir/move/delete — capability-gated, audited)
import { stationWriteRoutes } from './routes/station-writes.ts';
import { stationLifecycleRoutes } from './routes/station-lifecycle.ts';
import { stationCleanupRoutes } from './routes/station-cleanup.ts';
import { stationSkillsRoutes } from './routes/station-skills.ts';
import { harnessConfigRoutes } from './routes/harness-config.ts';
import { createSkillManagementRoutes, skillArtifactDownloadRoutes } from './routes/skill-management.ts';
import { stationChangesetRoutes } from './routes/station-changeset.ts';
import { stationTimelineRoutes } from './routes/station-timeline.ts';
import { nodePostureRoutes } from './routes/node-posture.ts';
import { runtimeCallbackRoutes } from './routes/runtime-callback.ts';
// ACP session routes (REST session management + console session WebSocket)
import { stationAcpRoutes } from './routes/station-acp.ts';
import { acpSessionViewRoutes } from './routes/acp-session-view.ts';
import { acpProxyRouter } from './routes/acp-proxy.ts';
// Middleware
import { activityLoggerMiddleware } from './middleware/activity-logger.ts';
import { registerEnabledProvisioners } from './services/provisioner/index.ts';
import { enabledProviders } from './services/provisioner/index.ts';
import { startNodeSweeper } from './services/sweeper/index.ts';
import { installStageProfilesAtStartup, startSuperpipelineBridge, stationBenchBusy } from './services/bridge/index.ts';
import { createEventReceipts, isBridgeEnabled, loadBridgeConfig, superpipelineRelayFromEnv } from './services/bridge/index.ts';
import { createGracefulShutdown } from './services/hub/index.ts';
import { httpServerSpans } from './telemetry/http-middleware.ts';
import { initTelemetry, readTelemetryConfig, shutdownTelemetry } from './telemetry/otel.ts';
import { mcpUnauthorized, resolveMcpCaller } from './mcp/auth.ts';
import { handleMcpRequest } from './mcp/server.ts';
import { createBridgeRosterRoute } from './routes/bridge-roster.ts';
import { createCapabilityCatalogRoute } from './routes/capability-catalog.ts';
import { createMatrixBridge, matrixBridgeConfig, startMatrixBridge, superdialConfig } from './services/matrix-as/index.ts';
import { createSuperdialRoutes } from './routes/superdial.ts';
import { onStationsAdopted, onProvisionStation } from './services/stations/index.ts';
import { preJoinNewIdentity, moveState, wireConvergenceListener } from './services/matrix-as/index.ts';
import { signalNodeToAdopt } from './services/matrix-as/index.ts';
import { createMatrixAsRoutes } from './routes/matrix-as.ts';
import { createMatrixPushRoutes } from './routes/matrix-push.ts';
import { createPushServicesFromEnv } from './services/push/index.ts';
import { setFleetSink } from './services/push/index.ts';
import { createLiveActivityRoutes, createWhoami } from './routes/live-activity.ts';
import { createStationMatrixRoutes } from './routes/station-matrix.ts';
import { createStationSayRoutes } from './routes/station-say.ts';
import { createMissionRoutes } from './routes/missions.ts';
// ACP session boot reconciliation (hub-owned sessions do not survive restarts)
import { reconcileOnBoot as reconcileAcpSessions, setStationHold } from './services/acp/index.ts';

validateConfig();

const telemetryConfig = readTelemetryConfig();
const telemetry = await initTelemetry(telemetryConfig);
console.log('telemetry:', telemetry ? `exporting OTLP to ${telemetryConfig.endpoint}` : '(disabled)');

// Held for the life of the process, from before migrations: operator scripts that must not run
// under a live hub (the cutover script did; any future one should) check for it. src/db/hub-running-lock.ts.
await holdHubRunningLock(connectionString);

console.log('Initializing database...');
await initDatabase();

// The hub operator seat comes from HUB_OPERATORS, when set (workspace authority spec, W3).
// validateConfig() has already refused a malformed value; unset leaves hub_operators alone.
const operatorSeats = await reconcileHubOperators();
if (operatorSeats) {
  console.log(
    `HUB_OPERATORS reconciled: +${operatorSeats.added.length} -${operatorSeats.removed.length}` +
      (operatorSeats.added.length || operatorSeats.removed.length
        ? ` (added ${operatorSeats.added.join(",") || "none"}; removed ${operatorSeats.removed.join(",") || "none"})`
        : ""),
  );
}

// Owners/admins of the workspace that owns the hub's service credential operate the hub. Learned
// from the plane; unknown (plane down) means no derived operators until a background retry learns
// it. A HUB_HOME_ORG pin that disagrees with the credential refuses the boot.
await learnHubHomeOrg();

const orphans = await resetOrphanedOnlineNodes();
if (orphans > 0) console.log(`Reset ${orphans} orphaned online node(s) to offline`);

// Mark ACP sessions from before the restart ended + best-effort close orphaned
// agent processes on nodes that are already back online.
await reconcileAcpSessions();

// No session opens on a station a remote bench stage holds, except that stage's own turn: its
// terminal may point at the card's bench. Asked by every open, under the station's open lock.
setStationHold(stationBenchBusy);

const errorLogger = createLogger('error-handler');

// Create the Hono app
// The Matrix bridge, or null when this deployment has not opted in. Built
// BEFORE the routes so both mounts share one client and one config; null means
// neither is mounted, and a homeserver talking to us gets a 404 rather than a
// half-built bridge.
const matrixBridge = createMatrixBridge();

/** The forge admin credential, or null when this hub has none (push provisioning then answers 503). */
const forgeConfig = config.forge.url && config.forge.adminToken
  ? { baseUrl: config.forge.url.replace(/\/+$/, ''), adminToken: config.forge.adminToken }
  : null;

// Each station's commit author is re-sent when its node connects: that is how identities provisioned
// before authors existed get one, and how a renamed agent's commits follow the rename.
configureGitAuthorSync({ forge: forgeConfig });

// Forge API grants: a reconcile sweep every 5 minutes (unref'd, never overlapping) plus one per node
// on reconnect — retries delivery, finishes revocations and node wipes, undoes stale rotations,
// reports orphan tokens. Only with a configured forge: without one nothing can be minted or revoked.
// With FORGE_PRINCIPAL_GRANTS=1 (and FORGE_SYNC_ORG) each sweep also keeps one minted token per agent on
// nodes whose broker is registered as a node broker, from the organization plane's access grants.
// With FORGE_SYNC_AUTO=1 (and the FORGE_SYNC_* settings) each sweep first applies the derived forge
// teams' plan, unless it holds a legacy-team action or a conflict: those wait for the operator.
const forgeSync = forgeSyncSettings(process.env);
if (forgeConfig) {
  configureForgeApiReconcile({
    ...forgeApiServiceDeps(forgeConfig),
    principalGrants: principalGrantsFromEnv(process.env, forgeConfig, orgPlaneClient),
    forgeSync: {
      vars: process.env,
      forge: forgeConfig,
      settings: forgeSync,
      plane: orgPlaneClient,
      // Audited in the hub's home workspace, as the operator's apply is; unknown means nothing applies.
      auditTenant: async () => {
        const org = hubHomeOrg();
        return org ? existingTenantForOrg(org) : null;
      },
    },
  });
}

const app = new Hono()
  // Before the request logger, so a span covers every later middleware too.
  .use('*', httpServerSpans())
  // Middleware
  //
  // The print function is not decoration. The homeserver authenticates appservice
  // transactions with `?access_token=…`, and Hono's logger prints the whole path — so every
  // Matrix event wrote a live credential into journald in clear. Redacting here closes the
  // recurrence; rotating the token alone would not (estate BACKLOG, 2026-09-01).
  .use('*', logger((message, ...rest) => console.log(redactUrlSecrets(message), ...rest)))
  // Outside CORS, so it sees the final response: the hub never sends 502/504, which an edge
  // would replace with a CORS-less HTML page (spec 2026-10-23, C16).
  .use('*', edgeSafeStatus)
  // CORS configuration
  .use('*', corsMiddleware)
  .use('*', securityHeadersMiddleware)
  .use('*', rateLimitMiddleware)
  .route('/', healthRoutes)
  // Public node enrollment (no session — node authenticates with a one-time token in the body)
  .route('/public/nodes', nodeEnrollRoutes)  // POST /public/nodes/enroll
  // Public node gateway (no session — node authenticates with long-term credentials)
  .route('/public/nodes', gatewayRoutes)     // GET /public/nodes/gateway (WSS)
  // Which issuer the console and `fleet login` should use: the org plane's (D5).
  .route('/public', createOrgPlaneDiscoveryRoutes())  // GET /public/org-plane
  // The hub is a pure resource server: it mints nothing and serves no key set. Every route that
  // used to live under /api/auth answers 410 (`issuer_moved`; the device inventory
  // `managed_by_org_plane`), so an old client is told where to go.
  .use('/api/auth/*', retiredIssuerRoutes())
  /**
   * POST /api/nodes/:nodeId/stations/:stationId/token — a node exchanging its
   * long-term `<nodeId>:<nodeSecret>` credential for a short-lived agent
   * token (asked of the org plane). `Bearer <nodeId>:<nodeSecret>` is not a
   * plane token and is never the static API_TOKEN either, so `authMiddleware`
   * below would 401 it before the route's own credential check ever ran. The
   * route authenticates itself; `/api` is still right for it (Bearer passes
   * CSRF, unlike the HMAC-signed `superpipeline-push` receiver under `/public`),
   * it just cannot sit behind a middleware built for a person.
   */
  .route('/api', stationTokenRoutes)
  .route('/api', checkpointCurrentRoutes)
  .route('/api', skillArtifactDownloadRoutes)
  /**
   * POST /api/nodes/:nodeId/stations/:stationId/matrix-credential — this
   * route's sibling redeeming a Matrix credential instead of a JWT. Same
   * self-authenticating Bearer, so it is registered here too, ahead of
   * `authMiddleware`. Mounted only when a Matrix bridge is configured —
   * with none, there is no homeserver to register or rotate an identity on,
   * so the route simply does not exist rather than 500ing on every call.
   * The mount decision itself lives in `stationMatrixCredentialRoutesFor`
   * (`station-matrix-credential.ts`) rather than inline here, so it has a
   * unit test that does not need to boot this whole file to run.
   */
  .route('/api', stationMatrixCredentialRoutesFor(matrixBridge))
  /**
   * POST /api/nodes/:nodeId/stations/:stationId/transcription — a node
   * reading its station's voice-note setting (API key included) for
   * `transcription.apply`. Same self-authenticating Bearer as the two above,
   * so it is registered here, ahead of `authMiddleware`. Always mounted: the
   * setting exists with or without a Matrix bridge.
   */
  .route('/api', createNodeTranscriptionRoutes())
  /**
   * POST /api/nodes/:nodeId/stations/:stationId/speech — the same, for the
   * spoken-reply setting `speech.apply` writes into a harness profile.
   */
  .route('/api', createNodeSpeechRoutes())
  /**
   * GET /api/fleet/dispatchable — the agents the holder of a plane token
   * may dispatch, for superpipeline's agent picker.
   *
   * Registered HERE, ahead of `authMiddleware`, because it verifies the token
   * itself and answers in its own error shape.
   *
   * It shares a prefix with `.route('/api/fleet', fleetRoutes)` further down
   * and does not collide with it today — that router serves `/agents` and
   * `/stats` — but it stays above it regardless, so that a wildcard added
   * there later cannot quietly pull this path behind the middleware.
   */
  .route('/', dispatchableRoutes)
  /**
   * GET /api/evidence/runs/:source/:externalRunId and /api/evidence/attempts/:attemptId —
   * superwitness's reads (contract C5). A plane token, verified by the route itself, so it sits here
   * ahead of `authMiddleware`, exactly as `dispatchableRoutes` does above.
   */
  .route('/', evidenceRoutes)
  /**
   * The MCP endpoint, mounted AHEAD of `authMiddleware` and resolving its own auth.
   *
   * The same position and the same reason as `dispatchableRoutes` above: `authMiddleware`
   * refuses any non-human principal, which is correct for the operator API and wrong for a
   * surface whose entire purpose is letting an agent see itself. What an agent may reach is
   * decided by which tools it is offered, not by which routes exist — see `mcp/tools.ts`.
   */
  .all('/mcp', async (c) => {
    const caller = await resolveMcpCaller(c.req.raw);
    if (!caller) return mcpUnauthorized();
    if ('refusal' in caller) return c.json(caller.refusal, 403);
    return handleMcpRequest(c.req.raw, caller);
  })

  /** Superlibrary's roster read: its own service-token auth, so ahead of `authMiddleware` like `/mcp`. */
  .route('/', createBridgeRosterRoute())
  /** The capability catalog and registry for services (CATALOG_READERS), ahead of `authMiddleware` for the same reason. */
  .route('/', createCapabilityCatalogRoute())

  .use('/api/*', authMiddleware)
  .use('/api/*', csrfMiddleware)
  .use('/api/*', activityLoggerMiddleware)
  // Admin endpoints (require admin role)
  .route('/api/admin', adminRouter)
  .route('/api', meRoutes)                                 // GET /api/me — who the caller is; workspace role + operator seat
  // Cloudflare webhook integration
  .route('/api/v2/cloudflare', cloudflareWebhookRoutes)
  // Node fleet management (authenticated)
  .route('/api/enrollment-tokens', enrollmentTokenRoutes)  // POST /api/enrollment-tokens
  .route('/api/nodes', nodeRoutes)                         // GET /api/nodes
  // Fleet aggregate read (Overview home — control-plane P1)
  .route('/api/fleet', fleetRoutes)                        // GET /api/fleet/agents, /api/fleet/stats
  .route('/api/runtimes', runtimeRoutes)                   // CRUD /api/runtimes
  // Station routes (detect, adopt, list, unadopt)
  .route('/api', stationRoutes)                            // GET/POST/DELETE /api/nodes/:id/... and /api/stations/:id
  .route('/api', purposeRoutes)                            // PUT /api/stations/:id/purpose, /api/nodes/:id/purpose
  .route('/api', stationTranscriptionRoutes())             // GET/PUT /api/stations/:id/transcription
  .route('/api', stationSpeechRoutes())                    // GET/PUT /api/stations/:id/speech
  .route('/api', speechVoicesRoutes())                     // GET /api/speech/voices, /api/speech/voices/:id/preview
  .route('/api', stationAvatarRoutes({                     // POST /api/stations/:id/matrix-avatar
    bridge: matrixBridge ? avatarBridgeFrom(matrixBridge) : undefined,
  }))
  // Station terminal WebSocket bridge (fleet console ↔ node PTY)
  .route('/api', stationTerminalRoutes)                    // WS /api/stations/:id/terminal
  // Station activity log (audit rows, fleet console)
  .route('/api', stationActivityRoutes)                    // GET /api/stations/:id/activity
  // Fleet-wide activity log (all stations for the authenticated user)
  .route('/api', fleetActivityRoutes)                      // GET /api/activity
  // Station write routes (fs.write/mkdir/move/delete — capability-gated, audited)
  .route('/api', stationWriteRoutes)                       // POST /api/stations/:id/fs/{write,mkdir,move,delete}
  .route('/api', stationLifecycleRoutes)                   // POST /api/stations/:id/lifecycle
  .route('/api', stationCleanupRoutes)                     // POST /api/stations/:id/cleanup/{plan,apply}
  .route('/api', stationSkillsRoutes)
  .route('/api', createSkillManagementRoutes())
  .route('/api', stationTimelineRoutes)                    // GET /api/stations/:id/timeline[/:session/checkpoints[/:id/diff]]
  .route('/api', stationChangesetRoutes)                   // POST /api/stations/:id/changeset/{status,diff}
  .route('/api', harnessConfigRoutes)                       // GET/PUT/DELETE /api/fleet/config/*, GET /api/stations/:id/config
  .route('/api', createMcpProxyRoutes())                     // GET/POST /api/fleet/mcp-proxy[/rotate], GET /api/stations/:id/mcp-proxy
  /**
   * Giving one station a forge push key, and taking it away.
   *
   * BELOW `authMiddleware`, unlike most forge-adjacent wiring: this is an operator acting on a
   * station they own, so it wants the same `getStation` ownership check every other station route
   * uses. The predecessor in #594 was a node calling in with its own credential and sat above.
   */
  .route('/api', createStationGitIdentityRoutes({ forge: forgeConfig }))
  /**
   * Forge API access grants (spec 2026-10-17-forge-api-access-design). Below `authMiddleware`;
   * the route itself demands the operator seat AND the control pair on every mutation.
   */
  .route('/api', createStationForgeApiRoutes({ forge: forgeConfig }))
  /** The forge fence from the plane's access grants: GET checks, POST applies a confirmed plan. */
  .route('/api', createForgeSyncRoutes({ forge: forgeConfig, settings: forgeSync, plane: orgPlaneClient }))
  .route('/api', createAgentApprovalRuleRoutes())
  .route('/api', nodePostureRoutes)                        // POST /api/nodes/:id/posture/scan
  .route('/public', runtimeCallbackRoutes)                 // POST /public/runtimes/:id/state
  .route('/api', stationAcpRoutes)                         // POST/GET /api/stations/:id/acp/sessions, WS /api/acp/sessions/:sessionId/ws
  .route('/api', acpSessionViewRoutes)                     // GET /api/acp/sessions/:sessionId[/events] — the console's session pages, owner only
  .route('/api', acpProxyRouter);                          // WS /api/acp/proxy — Doors: an editor's stdio, piped by `apn acp`

// ── The Matrix push gateway ──────────────────────────────────────────────────
//
// POST /_matrix/push/v1/notify — the homeserver asking for a phone to buzz.
// Unauthenticated by the Push Gateway spec, so it lives outside /api/* (no
// session, no CSRF) and defends itself: see `routes/matrix-push.ts`. Mounted
// always; answers 404 until the APNS_* / PUSH_APP_IDS variables are set.
const pushServices = createPushServicesFromEnv();
app.route('/_matrix/push/v1', createMatrixPushRoutes(pushServices.gateway));

// ── The fleet Live Activity ──────────────────────────────────────────────────
//
// POST/DELETE /_supermessage/v1/live-activity/tokens — the app registering the
// APNs tokens its Lock Screen fleet card is pushed to (supermessage spec
// 2026-09-29, Part A). Same origin as the push gateway; authenticated by the
// user's Matrix access token against the homeserver's whoami. Answers 503
// while the push gateway is off, and then nothing else changes: no sink is
// installed, so the Matrix path does no fleet lookups at all.
//
// These pushes carry agent names, step titles and decision questions to Apple
// in PLAINTEXT — an operator decision (2026-09-29), and the one exception to
// the gateway's ids-only rule. See `services/push/fleet/service.ts`.
if (pushServices.fleet) {
  setFleetSink(pushServices.fleet);
  void pushServices.fleet.restore().catch((err) =>
    console.error('fleet live activity: could not restore readers', err instanceof Error ? err.message : err),
  );
}
app.route(
  '/_supermessage/v1/live-activity',
  createLiveActivityRoutes({
    fleet: pushServices.fleet,
    whoami: createWhoami({ homeserverUrl: matrixBridgeConfig().homeserverUrl }),
  }),
);

// ── The Matrix Application Service ───────────────────────────────────────────
//
// Mounted OUTSIDE /api/* because the caller is a homeserver holding a shared
// secret, not a session — and only when the bridge is configured, so an
// unconfigured hub answers a homeserver with 404 rather than with a bridge that
// cannot act.
if (matrixBridge) {
  // Everything the ordered identity move needs, in one place: the appservice
  // client that can act as any `@agent_.*` user, and this homeserver's name.
  // Two call sites read it — the operator's authorise route (step 2) and the
  // convergence listener below (steps 5 and 6) — and they must be the same
  // deps or the two halves of one move could act on different homeservers.
  const identityMove = { domain: matrixBridge.config.domain, client: matrixBridge.client };

  // What the node reports on every detect, and the only thing that may set
  // the irreversible last step of a move going: convergence is `matrix_id`
  // becoming the address the station's occupying principal's handle implies
  // (design §1), and until it holds, the station keeps working under the
  // identity it already has. The registration itself lives in
  // `wireConvergenceListener` (`identity-move.ts`) rather than inline here,
  // so it has a unit test that does not need to boot this whole file to run.
  wireConvergenceListener(identityMove);

  // How a gate reaches a room, however it got here. Shared by the push
  // receiver and the sweep beneath it, so a swept gate and a pushed one cannot
  // be posted by two slightly different projections.
  const gateProjection = boardProjectionDeps(matrixBridge);

  // The optional SuperPipeline relay (SUPERPIPELINE_RELAY_CREDENTIAL_FILE): an Accounts service
  // credential holding approval-requests:relay, so SuperToolkit approval requests reach chat. Used
  // only for its own workspace's boards; absent, they do not reach chat (logged once).
  const relayBridge = isBridgeEnabled() ? loadBridgeConfig() : null;
  const superpipelineRelay = relayBridge ? superpipelineRelayFromEnv(relayBridge.baseUrl) : null;

  // POST /public/bridge/superpipeline/push — a board telling us a gate is open.
  //
  // Under /public, not /api, because the caller is a Worker holding a signing
  // secret rather than a browser holding a session — and /api/* carries the
  // CSRF middleware, which passes Bearer and would reject an HMAC-signed body.
  // `runtime-callback.ts` is already mounted here for the same reason.
  // One decision handler behind both doors, and one record of the event ids it has acted on, so a
  // decision the push and the event relay both deliver is acted on once (treaty phase 2).
  const decisionDeps = {
    tenantIdFor: tenantForBoard,
    ...gateProjection,
    approvalRequestAllowed: async (tenantId: string, boardId: string) =>
      superpipelineRelay ? (await relayTokenForBoard(superpipelineRelay, tenantId, boardId)) !== null : false,
    receipts: createEventReceipts(),
  };
  app.route(
    '/public',
    createSuperpipelinePushRoutes({ secret: process.env.SUPERPIPELINE_PUSH_SECRET, ...decisionDeps }),
  );

  // POST /public/bridge/superpipeline/events — the eleven decision events through the suite's event
  // relay, signed by the relay. Off (503) without TREATY_RELAY_DELIVERY_SECRET.
  app.route(
    '/public',
    createSuperpipelineEventsRoutes({ secret: process.env.TREATY_RELAY_DELIVERY_SECRET, ...decisionDeps }),
  );

  // …and the floor beneath it. superpipeline retries a push five times and then
  // dead-letters it, at which point the gate is silent on both sides: a card
  // blocked on an approval nobody was told about. This asks each board what it
  // is still waiting on. `projectGate` is idempotent on `gate_id`, so the two
  // paths are meant to overlap rather than to be arbitrated between.
  startGateSweeper({
    tenantIdFor: tenantForBoard,
    project: (tenantId, delivery) => projectGate(tenantId, delivery, gateProjection),
    /**
     * …and the floor beneath THAT: a gate decided anywhere but supermessage.
     *
     * `handleGateDecision` posts the receipt when a decision arrives as a Matrix event. A decision
     * made in superpipeline's web UI is resolved there directly, so nothing here learns of it and
     * the room card offers Approve and Reject for a decision already made, with no expiry. The
     * sweep already asks each board what is still pending; this settles what is not.
     */
    settleOutcome: (gateId, decision, decidedBy, chosen, heldUntil) =>
      matrixBridge.settleGate(gateId, decision, decidedBy, chosen, heldUntil),
    // …and the follow-up a manual-delivery approval owes: the floor beneath `delivery.pending`.
    // `projectDelivery` is idempotent on `gate_id`, as `projectGate` is.
    projectDelivery: (tenantId, delivery) => projectDelivery(tenantId, delivery, gateProjection),
    // …and its card closed when the board no longer owes it (settled on the board).
    settleDelivery: (gateId, opts) => matrixBridge.settleDelivery(gateId, opts),
    // …and cards waiting on a person: posted once per wait, and closed when the wait ends elsewhere.
    projectAttention: (tenantId, waiting) => projectAttention(tenantId, waiting, gateProjection),
    settleAttention: (key, opts) => matrixBridge.settleAttention(key, opts),
    onBoardAttention: (boardId, waiting) =>
      reconcileBoardAttention(boardId, waiting, { humansFor: matrixIdsForBoardHumans, postedFor: recordedAttention }),
    // What each board still waits on: the fleet card drops gates answered on the
    // board, and shows again the ones a restart forgot.
    // …and the escalations an admin who joined was owed, where posting them again failed.
    retryJoinReposts: (boardId) => retryEscalationReposts(boardId, gateProjection),
    onBoardPending: (boardId, gates) =>
      reconcileBoardGates(boardId, gates, { humansFor: matrixIdsForBoardHumans, projectionFor: projectionForGate }),
  }, {
    // Each board is told to push its gates and questions here, so they reach the room in seconds
    // and the sweep is the floor it was designed to be rather than the only path.
    push: {
      secret: process.env.SUPERPIPELINE_PUSH_SECRET,
      publicUrl: config.publicUrl,
      // The event relay delivers every decision here (the /events route above), so the push stops carrying them.
      decisionsByEventRelay: (process.env.TREATY_RELAY_DELIVERY_SECRET ?? "").trim() !== "",
      relay: superpipelineRelay,
    },
  });

  // The same floor, for an agent's questions. `projectElicitation` is idempotent on
  // `elicitation_id`, so push and sweep are meant to overlap rather than be arbitrated
  // between — and the settling half matters more here than it does for gates, because
  // a question is also retired when the same agent asks the next one.
  startElicitationSweeper({
    tenantIdFor: tenantForBoard,
    project: (tenantId, delivery) => projectElicitation(tenantId, delivery, gateProjection),
    postedAwaitingOutcome: postedElicitationsAwaitingOutcome,
    settle: (elicitationId, roomId) => matrixBridge.settleElicitation(elicitationId, roomId),
  }, { relay: superpipelineRelay });

  // Harness permissions projected into station rooms expire 30 minutes after they were asked
  // (charter: strict decisions and harness permissions bind their subject §5): the agent is told
  // `cancelled` rather than left parked, and the card is closed. Checked every minute; unref'd so
  // it never holds the process open.
  setInterval(() => void matrixBridge.expirePermissions(), 60_000).unref();

  // A board whose chat has moved out of this hub (BOARD_CHAT_MOVED_BOARDS) is told so once in its
  // old room, by the board's speaker. Nothing runs while no board has moved.
  startMovedBoardNotices((userId, roomId, body) => gateProjection.sendText(userId, roomId, body));

  app.route(
    '/_matrix/app/v1',
    createMatrixAsRoutes({
      hsToken: matrixBridge.config.hsToken,
      domain: matrixBridge.config.domain,
      // A human joining a board room is what a held gate or question waits on.
      // …and an admin an escalation invited sees the escalations sent before they joined.
      onEvent: withJoinWake((event) => matrixBridge.onEvent(event), joinWake(gateProjection)),
      onProvisionAlias: (alias) => matrixBridge.onProvisionAlias(alias),
      // Null unless a crypto store is configured, in which case the route
      // skips the step entirely — a deployment that has not opted in pays
      // nothing and behaves exactly as it did.
      onCryptoTransaction: matrixBridge.onCryptoTransaction ?? undefined,
    }),
  );

  // …and the operator-facing half, which IS session-authenticated.
  app.route(
    '/api',
    createStationMatrixRoutes({
      domain: matrixBridge.config.domain,
      provisionStation: (stationId) => matrixBridge.provision(stationId),
      credentials: {
        // An appservice registration returns an access_token directly — no
        // admin command, no password, no login round-trip.
        register: (localpart) => matrixBridge.client.registerWithCredentials(localpart),
        // And an appservice may LOG IN as any user in its own namespace, which
        // is how an identity that already exists gets new credentials without
        // the homeserver admin account this service exists to do away with.
        rotate: (localpart) => matrixBridge.client.rotateCredentials(localpart),
      },
      // Step 2 of the ordered move: the new identity goes into the room
      // before anything switches the credential. Wired here rather than
      // reached for inside the route, so the route stays testable and so a
      // hub with no bridge — which is where this route is not mounted at all
      // — cannot half-perform a move.
      preJoinNewIdentity: (stationId) => preJoinNewIdentity(stationId, identityMove),
      // Steps 3-5: the node is told to adopt, and whatever identity its
      // profile then reads as is announced through the SAME hook a detect
      // announces through — the one `wireConvergenceListener` above wired
      // `onNodeReportedMatrixId` to. That is the whole of convergence's
      // trigger; §4's "on its next detect" describes a detect that never
      // happens, because matrix.adopt restarts the harness rather than the
      // node-agent.
      signalNodeToAdopt: (args, signalDeps) => signalNodeToAdopt(args, signalDeps),
      // The four states of §1's invariant, for the console's panel. Same
      // function `moveInProgress` reads, so the operator's view and the gate
      // sweep's attribution can never disagree about what `waiting` means.
      moveState: (stationId) => moveState(stationId, matrixBridge.config.domain),
    }),
  );

  // An agent speaking without being spoken to — a cron job reporting in, and
  // the last thing keeping bridge mode short of parity with a harness's own
  // Matrix client.
  app.route(
    '/api',
    createStationSayRoutes({
      domain: matrixBridge.config.domain,
      client: matrixBridge.client,
    }),
  );

  // Rooms where several agents work together. A per-agent room is a DM; a
  // mission has several correspondents, so it is an ordinary room — and
  // ordinary rooms are what a space can group.
  app.route(
    '/api',
    createMissionRoutes({
      domain: matrixBridge.config.domain,
      client: matrixBridge.client,
    }),
  );
}

// ── superdial calls ──────────────────────────────────────────────────────────
//
// POST /internal/superdial/turns/:turnId/cancel — superdial-agent stopping a spoken turn the
// caller hung up on (bearer SUPERDIAL_AGENT_TOKEN). Mounted whatever the bridge's state, so a hub
// with calls off answers rather than 404s; each route refuses every caller while its token is
// unset. Outside /api/* for the reason the appservice is: the callers are machines with secrets.
{
  const superdial = superdialConfig();
  app.route(
    '/internal/superdial',
    createSuperdialRoutes({
      agentToken: superdial.agentToken,
      membershipToken: superdial.membershipToken,
      calls: matrixBridge?.calls ?? null,
    }),
  );
}

app.onError((err, c) => {
  const requestId = c.req.header('x-request-id') || crypto.randomUUID();
  const isProduction = config.nodeEnv === 'production';

  errorLogger.error('Unhandled error', {
    requestId,
    error: err.message,
    stack: err.stack,
    path: c.req.path,
    method: c.req.method,
    userId: c.get('user')?.id,
  });

  // The plane was needed for an answer and could not be reached: say so, as a 503 (design §5.7).
  const outage = orgPlaneOutageBody(err);
  if (outage) return c.json(outage, 503);

  let status = 500;
  if ('status' in err && typeof err.status === 'number') {
    status = err.status;
  }

  return c.json(
    {
      error: isProduction ? 'Internal Server Error' : err.name,
      message: isProduction ? 'An unexpected error occurred' : err.message,
      requestId,
      ...(isProduction ? {} : { stack: err.stack }),
    },
    status as Parameters<typeof c.json>[1]
  );
});

app.notFound((c) => {
  return c.json(
    {
      error: 'Not Found',
      message: `Route ${c.req.method} ${c.req.path} not found`,
    },
    404
  );
});

export type AppType = typeof app;

// Export app for testing
export { app };

// Register runtime provisioner drivers (Docker/Cloudflare) for enabled providers.
// Without this, provisioning returns 400 ("provider not registered").
registerEnabledProvisioners();
console.log('Provisioners registered:', enabledProviders().join(', ') || '(none enabled)');

// Expire silent nodes whose TCP close never fired (killed VM, dropped network).
const stopNodeSweeper = startNodeSweeper();
console.log('Node heartbeat sweeper started (45s threshold)');

// Claim work from a superpipeline board, if this hub has been told to.
// Off unless ENABLE_SUPERPIPELINE_BRIDGE=true — a hub that has not opted in
// constructs nothing here, exactly like an unregistered provisioner driver.
// Bench stages written with `fleet bench stage` are checkpoint profiles; install them before the
// bridge's first claim cycle.
await installStageProfilesAtStartup();
const bridge = await startSuperpipelineBridge();
console.log(
  'superpipeline bridge:',
  bridge ? `claiming as ${bridge.agents.join(', ')}` : '(disabled)',
);

// Give every station a Matrix identity and a room, if the bridge is on. Runs
// after the routes are mounted so a homeserver that starts pushing immediately
// finds somewhere to push to.
if (matrixBridge) {
  // A station adopted at noon must not wait for a restart to get a room.
  onStationsAdopted(async (stationIds) => {
    for (const id of stationIds) await matrixBridge.provision(id);
  });
  // Nor must an agent assigned at noon. Adoption fires before a station has
  // an occupant, and a bridge-mode station with none is exactly what
  // `provision.ts` returns early from — so without this the console could
  // create an agent, put it in a station, and leave it with no room at all
  // until the next restart. `routes/agents-admin.ts` awaits this one.
  onProvisionStation((stationId) => matrixBridge.provision(stationId), matrixBridge.config.domain);
  await startMatrixBridge(matrixBridge);
} else {
  console.log('matrix bridge: (disabled)');
}

// Close native Matrix crypto before Bun tears down napi's Tokio runtime. The
// shutdown coordinator is shared by both signals so duplicate delivery cannot
// interrupt cleanup halfway through.
const shutdown = createGracefulShutdown({
  stopSweeper: () => { stopNodeSweeper(); configureForgeApiReconcile(null); },
  stopBridge: bridge?.stop.bind(bridge),
  closeMatrixBridge: matrixBridge?.close.bind(matrixBridge),
  flushTelemetry: () => shutdownTelemetry(3_000),
});
process.on('SIGINT', () => { void shutdown('SIGINT'); });
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });

// Start server
const port = config.port;

console.log(`
╔═══════════════════════════════════════════════════════════════╗
║              AgentPod Fleet Console — Hub API                 ║
╠═══════════════════════════════════════════════════════════════╣
║  Port:        ${String(port).padEnd(46)}║
║  Environment: ${config.nodeEnv.padEnd(46)}║
║  Database:    ${describeDatabase(config.database.url).padEnd(46)}║
╠═══════════════════════════════════════════════════════════════╣
║  Auth: the organization plane (ORG_PLANE_ISSUER) issues every ║
║  token; GET /public/org-plane says where. /api/auth/* is 410. ║
╠═══════════════════════════════════════════════════════════════╣
║  Admin Endpoints (operator seat):                             ║
║  - GET  /api/admin/principals          Workspace principals   ║
║  - GET  /api/admin/audit-log            Admin audit log       ║
╠═══════════════════════════════════════════════════════════════╣
║  Node Fleet Endpoints:                                        ║
║  - POST /public/nodes/enroll          Enroll node             ║
║  - GET  /public/nodes/gateway         Node gateway (WSS)      ║
║  - GET  /api/nodes                    List nodes              ║
║  - GET  /api/enrollment-tokens        List tokens             ║
║  - POST /api/enrollment-tokens        Create token            ║
╠═══════════════════════════════════════════════════════════════╣
║  Runtime Endpoints:                                           ║
║  - GET  /api/runtimes                 List runtimes           ║
║  - POST /api/runtimes                 Provision runtime       ║
║  - DELETE /api/runtimes/:id           Destroy runtime         ║
╠═══════════════════════════════════════════════════════════════╣
║  Station Endpoints:                                           ║
║  - GET  /api/stations                 List stations           ║
║  - GET  /api/stations/:id             Get station             ║
║  - WS   /api/stations/:id/terminal    Station terminal        ║
║  - GET  /api/stations/:id/activity    Station audit log       ║
║  - GET  /api/activity                 Fleet-wide activity     ║
║  - POST /api/stations/:id/fs/write    Write file              ║
║  - POST /api/stations/:id/lifecycle   Lifecycle control       ║
║  - POST /api/stations/:id/cleanup     Cleanup (plan/apply)    ║
╚═══════════════════════════════════════════════════════════════╝
`);

export default {
  port,
  fetch: app.fetch,
  websocket,
};
