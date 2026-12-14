/** The plan's identity: sha256 of its canonical JSON (object keys sorted, arrays as planned). */
import { createHash } from "node:crypto";
import type { SyncPlan } from "./plan";

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const parts = Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .toSorted()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`);
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

export const canonicalPlanJson = (plan: SyncPlan): string => canonical(plan);
export const planHash = (plan: SyncPlan): string => createHash("sha256").update(canonical(plan)).digest("hex");
