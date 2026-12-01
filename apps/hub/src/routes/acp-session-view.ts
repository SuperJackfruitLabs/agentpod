/**
 * A session's own page in the console — the reads behind `/sessions/<id>` and
 * `/sessions/<id>/transcript` (mounted at /api, behind `authMiddleware`):
 *
 *   GET /api/acp/sessions/:sessionId                       → AcpSessionContext
 *   GET /api/acp/sessions/:sessionId/events?after=&limit=  → AcpSessionEventsPage
 *
 * Permission and turn cards in Matrix rooms will link to those pages with nothing but the session
 * id (charter, 2026-12-01 "permission and turn cards link to the console"), so the id arrives from
 * a room: untrusted, and possibly someone else's. Only the session's owner, in the workspace the
 * request acts in, gets an answer (`services/acp/view.ts` holds the rule). Anyone else, an id that
 * does not exist and an id that could not be one all get the same `404 {error:"not_found"}`, never
 * a 403, so a link confirms nothing to a person who may not open it. 401 anonymous.
 *
 * Answering a pending permission is not here: the page attaches the console's session socket
 * (`/api/acp/sessions/:sessionId/ws`, station-acp.ts), which already answers for the owner.
 */
import { Hono } from "hono";
import type { AcpSessionEventsPage } from "@agentpod/contract";
import type { AuthUser } from "../auth/middleware";
import { EVENT_PAGE_DEFAULT, isOwnSession, sessionContext, sessionEventPage } from "../services/acp";

/** What a session id can look like (`acps_` + a UUID today). Anything else is not a session. */
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const WHOLE = /^\d{1,9}$/;

const NOT_FOUND = { error: "not_found" } as const;

function viewer(user: AuthUser | undefined) {
  if (!user || user.id === "anonymous") return null;
  return { tenantId: user.tenantId, userId: user.id };
}

export const acpSessionViewRoutes = new Hono()
  .get("/acp/sessions/:sessionId", async (c) => {
    const who = viewer(c.get("user"));
    if (!who) return c.json({ error: "Unauthorized" }, 401);
    const sessionId = c.req.param("sessionId");
    if (!SESSION_ID.test(sessionId)) return c.json(NOT_FOUND, 404);
    const context = await sessionContext(who, sessionId);
    if (!context) return c.json(NOT_FOUND, 404);
    return c.json(context);
  })
  .get("/acp/sessions/:sessionId/events", async (c) => {
    const who = viewer(c.get("user"));
    if (!who) return c.json({ error: "Unauthorized" }, 401);
    const sessionId = c.req.param("sessionId");
    // The id first: a malformed or foreign id must not be told apart by a range error.
    if (!SESSION_ID.test(sessionId)) return c.json(NOT_FOUND, 404);

    const afterRaw = c.req.query("after");
    const limitRaw = c.req.query("limit");
    const badAfter = afterRaw !== undefined && afterRaw !== "" && !WHOLE.test(afterRaw);
    const badLimit = limitRaw !== undefined && limitRaw !== "" && (!WHOLE.test(limitRaw) || Number(limitRaw) < 1);
    if (badAfter || badLimit) {
      // Ownership before the range: someone else's session is 404 whatever its query says, and
      // a bad range is refused without reading a single event.
      return (await isOwnSession(who, sessionId)) ? c.json({ error: "bad_range" }, 400) : c.json(NOT_FOUND, 404);
    }

    const page = await sessionEventPage(who, sessionId, {
      after: afterRaw ? Number(afterRaw) : 0,
      limit: limitRaw ? Number(limitRaw) : EVENT_PAGE_DEFAULT,
    });
    if (!page) return c.json(NOT_FOUND, 404);
    return c.json({ sessionId, ...page } satisfies AcpSessionEventsPage);
  });
