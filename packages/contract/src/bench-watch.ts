/**
 * Watching a card's bench (Go `internal/benchbridge` watch.go): a workspace admin gets a read-only
 * SSH certificate for the bench a card works in.
 *
 * - `bench.watch` (capability `bench.watch`): the hub asks the bench host's node to grant the
 *   person's principal read access to the card's bench for `grant_hours`, then to have SuperBench
 *   sign a watcher certificate for the public key the person sent. The private key never leaves
 *   the person's machine. The node derives the bench from the card exactly as a prepare does.
 * - `bench.unwatch`: the node removes that principal's grants on the card's bench.
 *
 * The node-verb bodies are snake_case like the Go types; the admin route bodies are camelCase.
 * Every request is strict: an unknown field is refused. Times are RFC 3339 UTC to the second.
 * `fixtures/bench-watch.json` is read by this package's tests and by Go's TestWatchFixtureParity.
 */
import { z } from "zod";

export const BENCH_WATCH_CAPABILITY = "bench.watch";
export const BENCH_WATCH_VERB = "bench.watch";
export const BENCH_UNWATCH_VERB = "bench.unwatch";

const cardId = z.string().regex(/^card_[A-Za-z0-9]{6,}$/);
const principal = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._@:+-]{0,127}$/);
/** Printable, at most 8192 bytes: the node's bound. The key type is SuperBench's to check. */
const publicKey = z.string().min(1).regex(/^[^\x00-\x1f\x7f]+$/).refine((k) => new TextEncoder().encode(k).length <= 8192);
const hours = z.number().int().min(1).max(24);
const wholeSecond = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
const selector = { tenant_id: z.string().min(1), board_id: z.string().min(1), station_id: z.string().min(1), card_id: cardId };

/** Why a verb changed nothing. `unsupported`: the stage is not a registered or remote launch, or the host's SuperBench predates watching. */
export const BenchWatchRefusalCode = z.enum(["unavailable", "unsupported", "invalid", "forbidden", "not_found", "conflict", "watchers_off"]);
export type BenchWatchRefusalCode = z.infer<typeof BenchWatchRefusalCode>;

export const BenchWatchRequest = z.strictObject({ ...selector, principal, public_key: publicKey, grant_hours: hours });
export type BenchWatchRequest = z.infer<typeof BenchWatchRequest>;

/** Public material only: never a lease token or a private key. */
export const BenchWatchCredential = z.strictObject({
  certificate: z.string().regex(/^(ssh-ed25519|ecdsa-sha2-nistp256)-cert-v01@openssh\.com /),
  user: z.string().regex(/^b-[a-f0-9]{32}$/),
  address: z.string().min(1),
  host_key: z.string().min(1),
  host_key_fingerprint: z.string().startsWith("SHA256:"),
  working_directory: z.string().startsWith("/"),
  valid_before: wholeSecond,
  grant_id: z.string().regex(/^[a-f0-9]{32}$/),
  principal,
});
export type BenchWatchCredential = z.infer<typeof BenchWatchCredential>;

export const BenchWatchReply = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("issued"), credential: BenchWatchCredential, grant_expires_at: wholeSecond }),
  z.strictObject({ state: z.literal("refused"), code: BenchWatchRefusalCode }),
]);
export type BenchWatchReply = z.infer<typeof BenchWatchReply>;

export const BenchUnwatchRequest = z.strictObject({ ...selector, principal });
export type BenchUnwatchRequest = z.infer<typeof BenchUnwatchRequest>;

/** `revoked` removed grants; `absent` had none; a refusal counts what was removed before it. */
export const BenchUnwatchReply = z.discriminatedUnion("state", [
  z.strictObject({ state: z.enum(["revoked", "absent"]), removed: z.number().int().nonnegative() }),
  z.strictObject({ state: z.literal("refused"), code: BenchWatchRefusalCode, removed: z.number().int().nonnegative() }),
]);
export type BenchUnwatchReply = z.infer<typeof BenchUnwatchReply>;

/** `POST /api/admin/bench/watch`: the person's public key and how long to watch (8 hours by default). */
export const BenchWatchAdminRequest = z.strictObject({ cardId, publicKey, hours: hours.default(8) });
export type BenchWatchAdminRequest = z.infer<typeof BenchWatchAdminRequest>;

export const BenchWatchAdminReply = z.strictObject({
  certificate: BenchWatchCredential.shape.certificate,
  user: BenchWatchCredential.shape.user,
  address: z.string().min(1),
  hostKey: z.string().min(1),
  hostKeyFingerprint: z.string().startsWith("SHA256:"),
  workingDirectory: z.string().startsWith("/"),
  validBefore: wholeSecond,
  grantId: BenchWatchCredential.shape.grant_id,
  grantExpiresAt: wholeSecond,
  principal,
});
export type BenchWatchAdminReply = z.infer<typeof BenchWatchAdminReply>;

export const BenchUnwatchAdminRequest = z.strictObject({ cardId });
export type BenchUnwatchAdminRequest = z.infer<typeof BenchUnwatchAdminRequest>;
export const BenchUnwatchAdminReply = z.strictObject({ removed: z.number().int().nonnegative() });
export type BenchUnwatchAdminReply = z.infer<typeof BenchUnwatchAdminReply>;
