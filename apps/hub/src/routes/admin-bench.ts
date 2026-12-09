/**
 * Bench stages and the bench doctor, as an operator surface — `fleet bench`.
 *
 *   GET    /api/admin/bench/stages            every stage in the workspace, with what its node serves
 *   POST   /api/admin/bench/stages            add one (BenchStageAddRequest)
 *   PATCH  /api/admin/bench/stages/:name      change one (BenchStageSetRequest)
 *   DELETE /api/admin/bench/stages/:name      remove one (?restoreToken=true: and restore its roster row's previous token)
 *   GET    /api/admin/bench/doctor?stage=|station=[&execution=remote&benchNode=N]
 *   POST   /api/admin/bench/watch             a read-only certificate for a card's bench (BenchWatchAdminRequest)
 *   POST   /api/admin/bench/unwatch           remove the caller's watch grants on it (BenchUnwatchAdminRequest)
 *
 * Mounted inside the admin guard (admin.ts): a stage decides which bench runs a board's work and
 * whose grants it spends, and watching reads a card's bench, which is workspace administration. No
 * response carries a clone URL, a worker argument, a token or a private key; a watch reply carries
 * the certificate, which is public. The rules live in `services/bridge/bench-stages.ts` and
 * `services/bridge/bench-watch.ts`.
 */
import { Hono } from "hono";
import { BenchStageAddRequest, BenchStageSetRequest, BenchUnwatchAdminRequest, BenchWatchAdminRequest } from "@agentpod/contract";

import { resolveTenantId } from "../auth/tenant";
import { addBenchStage, benchDoctor, listBenchStages, removeBenchStage, setBenchStage, unwatchCardBench, watchCardBench } from "../services/bridge";

async function bodyOf(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return undefined;
  }
}

const issues = (error: { issues: { path: PropertyKey[]; message: string }[] }) =>
  error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ");

export const adminBenchRouter = new Hono()
  .get("/stages", async (c) => c.json(await listBenchStages(resolveTenantId(c))))
  .post("/stages", async (c) => {
    const parsed = BenchStageAddRequest.safeParse(await bodyOf(c.req.raw));
    if (!parsed.success) return c.json({ error: issues(parsed.error) }, 400);
    const out = await addBenchStage(c.get("user").id, resolveTenantId(c), parsed.data);
    return c.json(out.body, out.status);
  })
  .patch("/stages/:name", async (c) => {
    const parsed = BenchStageSetRequest.safeParse(await bodyOf(c.req.raw));
    if (!parsed.success) return c.json({ error: issues(parsed.error) }, 400);
    const out = await setBenchStage(c.get("user").id, resolveTenantId(c), c.req.param("name"), parsed.data);
    return c.json(out.body, out.status);
  })
  .delete("/stages/:name", async (c) => {
    // `?restoreToken=true`: also return the stage's roster row to the claim token it held before `add` switched it.
    const restoreToken = c.req.query("restoreToken") === "true";
    const out = await removeBenchStage(c.get("user").id, resolveTenantId(c), c.req.param("name"), { restoreToken });
    return c.json(out.body, out.status);
  })
  .get("/doctor", async (c) => {
    const stage = c.req.query("stage") || undefined;
    const station = c.req.query("station") || undefined;
    if (!stage && !station) return c.json({ error: "name a stage or a station" }, 400);
    // A station with no stage yet that will serve a remote stage: `execution=remote&benchNode=N`.
    const execution = c.req.query("execution") || undefined;
    const benchNode = c.req.query("benchNode") || undefined;
    if (execution !== undefined && execution !== "remote" && execution !== "one-shot")
      return c.json({ error: "execution is one-shot or remote" }, 400);
    if ((execution !== undefined || benchNode !== undefined) && (stage || !station))
      return c.json({ error: "execution and benchNode describe the stage a station will serve: give them with station, not stage" }, 400);
    if ((execution === "remote") !== (benchNode !== undefined))
      return c.json({ error: "a remote stage names its bench node (benchNode), and only a remote one does" }, 400);
    const report = await benchDoctor(resolveTenantId(c), { ...(stage ? { name: stage } : {}), ...(station ? { stationId: station } : {}),
      ...(benchNode ? { benchNodeId: benchNode } : {}) });
    if (!report) return c.json({ error: stage ? `no stage named ${stage} in this workspace` : "no such station in this workspace" }, 404);
    return c.json(report);
  })
  .post("/watch", async (c) => {
    const parsed = BenchWatchAdminRequest.safeParse(await bodyOf(c.req.raw));
    if (!parsed.success) return c.json({ error: issues(parsed.error) }, 400);
    const out = await watchCardBench(c.get("user").id, resolveTenantId(c), parsed.data);
    return c.json(out.body, out.status);
  })
  .post("/unwatch", async (c) => {
    const parsed = BenchUnwatchAdminRequest.safeParse(await bodyOf(c.req.raw));
    if (!parsed.success) return c.json({ error: issues(parsed.error) }, 400);
    const out = await unwatchCardBench(c.get("user").id, resolveTenantId(c), parsed.data);
    return c.json(out.body, out.status);
  });
