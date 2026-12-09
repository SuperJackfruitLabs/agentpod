/**
 * What each running bridge loop is doing, as the roster list shows it (`loop` on a bridge agent in
 * `GET /api/admin/bridge/agents`, and so `fleet bridge list`). Process-local: the supervisor in
 * this hub publishes it, and a hub with the bridge off publishes nothing.
 */

/** Consecutive credential refusals after which a loop says, at error level and here, that a person should look. */
export const AUTH_ATTENTION_AFTER = 3;

export interface BridgeLoopStatus {
  /**
   * `claiming`: cycling normally. `credential-refused`: SuperPipeline has refused this agent's
   * credential `AUTH_ATTENTION_AFTER` or more times in a row; the loop keeps retrying, backed off.
   * `restarting`: the loop ended and the supervisor starts it again at `ended.restartAt`.
   */
  state: "claiming" | "credential-refused" | "restarting";
  cycles: number;
  lastCycleAt: string | null;
  /** When the cycle in flight started. A cycle lasts as long as the card's work. */
  cycleSince?: string;
  credentialRefusals?: { count: number; status: number; path: string; since: string; lastAt: string };
  ended?: { reason: string; at: string; restartAt: string };
  /** Restarts since the loop last ran healthily. */
  restarts: number;
}

const providers = new Map<string, () => BridgeLoopStatus | undefined>();

/** Publish a loop's status under its loop key; returns the unpublish, which removes only this provider. */
export function publishLoopStatus(key: string, provider: () => BridgeLoopStatus | undefined): () => void {
  providers.set(key, provider);
  return () => {
    if (providers.get(key) === provider) providers.delete(key);
  };
}

/** The status of the loop running under `key` in this process, or undefined when none is. */
export function bridgeLoopStatus(key: string): BridgeLoopStatus | undefined {
  return providers.get(key)?.();
}
