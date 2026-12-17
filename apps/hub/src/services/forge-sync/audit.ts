/**
 * One audit row per applied change (`forge.sync.change`), whoever applies: the operator through
 * `POST /api/forge/sync`, or the automatic sync as `system:forge-sync-auto`. A row that cannot be
 * written is logged and never stops the apply.
 */
import type { DbExecutor } from "../../db/drizzle";
import { createLogger } from "../../utils/logger";
import { recordAudit } from "../audit";

const log = createLogger("forge-sync-audit");

export function forgeSyncAuditor(
  db: DbExecutor,
  who: { tenantId: string; actor: string },
): (change: string, outcome: "ok" | "error") => Promise<void> {
  return async (change, outcome) => {
    try {
      const h = await recordAudit(db, {
        tenantId: who.tenantId,
        userId: who.actor,
        nodeId: "hub",
        stationKey: "forge-sync",
        verb: "forge.sync.change",
        params: { actor: who.actor, system: "forge-sync", action: change },
      });
      await h.done(outcome);
    } catch {
      log.error("forge sync audit row could not be written", { outcome });
    }
  };
}
