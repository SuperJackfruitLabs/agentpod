/** The plan's identity: sha256 of its canonical JSON (object keys sorted, arrays as planned). */
import { createHash } from "node:crypto";
import type { SyncPlan } from "./plan";

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object";

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isObject(v)) {
    const o = v;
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
