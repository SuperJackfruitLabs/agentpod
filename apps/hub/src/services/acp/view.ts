/**
 * A session's own page in the console: the session in its station's context, and its stored
 * events for the transcript.
 *
 * The read rule is the console's, and it is in ONE place, `ownSession`: a session and its
 * transcript are their owner's, in the workspace the request acts in (`acp_sessions.user_id` is
 * the caller AND `acp_sessions.tenant_id` is the caller's tenant). Nobody else reads them, a
 * workspace owner/admin included: the history dialog lists other people's sessions for an admin,
 * but those rows never attach (`SessionHistory.svelte`). The session socket's check (`getSession`)
 * filters on `user_id` alone; this one also requires the request's workspace, so it is the
 * stricter of the two (a person in two workspaces reaches a session only from the one it is in).
 * Everything else here starts from a row `ownSession` returned.
 *
 * Stations and nodes are read by tenant only (they are the workspace's, W4). The station may
 * have been removed since: a transcript outlives its station by design (no FK, see the schema).
 */
import { and, asc, eq, gt } from "drizzle-orm";
import { AcpEventType, type AcpEvent, type AcpSessionContext } from "@agentpod/contract";
import { db } from "../../db/drizzle";
import { acpEvents, acpSessions } from "../../db/schema/acp";
import { nodes } from "../../db/schema/nodes";
import { stations } from "../../db/schema/stations";
import { tenantScope } from "../../db/tenant-scope";
import { toContract } from "./rows";

/** Who is asking, in which workspace. */
export interface SessionViewer {
  tenantId: string;
  userId: string;
}

/** The largest page of events one request returns. */
export const EVENT_PAGE_MAX = 1000;
/** The page size when none is asked for. */
export const EVENT_PAGE_DEFAULT = 500;

async function ownSession(viewer: SessionViewer, sessionId: string) {
  const [row] = await db
    .select()
    .from(acpSessions)
    .where(tenantScope(acpSessions, viewer.tenantId, eq(acpSessions.id, sessionId), eq(acpSessions.userId, viewer.userId)))
    .limit(1);
  return row ?? null;
}

/** Whether `sessionId` is the viewer's own session — the same rule, for a caller that needs only that. */
export async function isOwnSession(viewer: SessionViewer, sessionId: string): Promise<boolean> {
  return (await ownSession(viewer, sessionId)) !== null;
}

/** The viewer's own session with its station and node, or null (not theirs, or no such session). */
export async function sessionContext(viewer: SessionViewer, sessionId: string): Promise<AcpSessionContext | null> {
  const row = await ownSession(viewer, sessionId);
  if (!row) return null;

  const [station] = await db
    .select({
      id: stations.id,
      name: stations.displayName,
      harness: stations.harness,
      nodeId: stations.nodeId,
      capabilities: stations.capabilities,
    })
    .from(stations)
    .where(tenantScope(stations, viewer.tenantId, eq(stations.id, row.stationId)))
    .limit(1);

  // Tenant-scoped too, though `stations_node_tenant_fk` already makes a station on another
  // workspace's node unrepresentable: no data can reach this check, so it is defence in depth.
  let node: { id: string; name: string } | null = null;
  if (station) {
    const [n] = await db
      .select({ id: nodes.id, name: nodes.name })
      .from(nodes)
      .where(tenantScope(nodes, viewer.tenantId, eq(nodes.id, station.nodeId)))
      .limit(1);
    node = n ?? null;
  }

  return {
    session: toContract(row),
    station: station ? { ...station, capabilities: station.capabilities ?? [] } : null,
    node,
  };
}

/**
 * One page of the viewer's own session's events after `after`, in seq order, or null when the
 * session is not theirs. `nextAfter` is null once the page reaches the session's last event.
 */
export async function sessionEventPage(
  viewer: SessionViewer,
  sessionId: string,
  opts: { after: number; limit: number },
): Promise<{ events: AcpEvent[]; nextAfter: number | null } | null> {
  const session = await ownSession(viewer, sessionId);
  if (!session) return null;
  const limit = Math.min(Math.max(1, opts.limit), EVENT_PAGE_MAX);

  // One row more than the page, to know whether another page follows without a second query.
  const rows = await db
    .select()
    .from(acpEvents)
    .where(tenantScope(acpEvents, viewer.tenantId, and(eq(acpEvents.sessionId, session.id), gt(acpEvents.seq, opts.after))))
    .orderBy(asc(acpEvents.seq))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const events: AcpEvent[] = [];
  for (const r of page) {
    // A type this contract does not know is skipped, as the console drops a frame it cannot read.
    const type = AcpEventType.safeParse(r.type);
    if (!type.success) continue;
    events.push({ sessionId: r.sessionId, seq: r.seq, type: type.data, payload: r.payload, createdAt: r.createdAt.toISOString() });
  }
  // The cursor is the last ROW read, not the last event kept, so a skipped row is never re-read.
  return { events, nextAfter: rows.length > limit ? (page.at(-1)?.seq ?? null) : null };
}
