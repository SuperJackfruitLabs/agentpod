import type { ForgeApiPreset } from "@agentpod/contract";

import { ForgeApiConfigError } from "./errors";
import { listAgentTokens, mintAgentToken, revokeAgentToken } from "../forge";
import type { ForgeGrantRef, ForgeProvider, ProviderDeps } from "./providers";

/**
 * Forgejo token scopes per preset. Every minted token is limited to the grant's repositories, and
 * Forgejo accepts only `read:repository`, `write:repository`, `read:issue` and `write:issue` on a
 * token limited to specific repositories: it refuses the mint (HTTP 400) for any other scope. So no
 * preset may add one, and a minted token cannot call `GET /api/v1/user` (that needs `read:user`).
 * `checkToken` proves a new token without that endpoint.
 */
export const REPO_LIMITED_SCOPES: readonly string[] = ["read:repository", "write:repository", "read:issue", "write:issue"];

const SCOPES: Record<Exclude<ForgeApiPreset, "none">, string[]> = {
  read: ["read:repository"],
  issues: ["read:repository", "write:issue"],
  "pull-requests": ["read:repository", "write:issue", "write:repository"],
  maintain: ["write:repository", "write:issue"],
};

/** One name per grant generation, so a rotation never collides with the token it replaces. */
export function tokenName(grant: Pick<ForgeGrantRef, "id" | "generation">): string {
  return `agentpod-${grant.id}-g${grant.generation}`;
}

export function createForgejoProvider(deps: ProviderDeps): ForgeProvider {
  const need = () => {
    if (!deps.cfg) throw new Error("forge: the forgejo provider needs the forge admin config to mint or revoke.");
    return deps.cfg;
  };
  return {
    kind: "forgejo",
    modes: ["minted", "supplied"],
    async mint(account, spec) {
      const minted = await mintAgentToken(need(), account, spec, deps.fetchImpl);
      return { id: minted.id, name: minted.name, secret: minted.secret };
    },
    async revoke(account, handle) {
      await revokeAgentToken(need(), account, handle.name, deps.fetchImpl);
    },
    async listTokens(account) {
      return listAgentTokens(need(), account, deps.fetchImpl);
    },
    /**
     * A repository-limited token cannot read `GET /api/v1/user`, so the check is in two parts:
     * (a) the token reads the first repository it was minted for (it works), and (b) the admin's
     * listing of `account`'s tokens holds one whose `token_last_eight` matches it (it is that
     * account's). Errors carry status codes only, never the token or a response body.
     */
    async checkToken(account, secret, repositories) {
      const cfg = need();
      const fetchImpl = deps.fetchImpl ?? fetch;
      const repo = repositories[0]?.split("/");
      if (!repo || repo.length !== 2 || !repo[0] || !repo[1]) {
        throw new Error("forge: checking the new token needs the repository it was minted for.");
      }
      if (secret.length < 8) throw new Error("forge: checking the new token failed (malformed token).");
      let res: Response;
      try {
        res = await fetchImpl(`${cfg.baseUrl}/api/v1/repos/${encodeURIComponent(repo[0])}/${encodeURIComponent(repo[1])}`, {
          method: "GET",
          headers: { Authorization: `token ${secret}`, Accept: "application/json" },
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        });
      } catch {
        // The underlying error may quote the request; say nothing of it.
        throw new Error("forge: checking the new token failed (network error).");
      }
      if (res.status !== 200) {
        throw new Error(`forge: checking the new token failed: it could not read its repository (HTTP ${res.status}).`);
      }
      // The listing uses the admin credential, never the new token, and refuses with a status only.
      const listed = await listAgentTokens(cfg, account, deps.fetchImpl);
      const lastEight = secret.slice(-8);
      if (!listed.some((t) => t.lastEight === lastEight)) {
        throw new Error(`forge: checking the new token failed: it is not among ${account}'s tokens (wrong identity).`);
      }
      return { login: account };
    },
    expectedIdentity(grant) {
      if (grant.mode === "supplied") {
        if (!grant.expectedLogin) throw new Error("forge: a supplied grant needs its declared login.");
        return grant.expectedLogin;
      }
      return grant.account;
    },
    mintScopes(grant) {
      if (grant.mode !== "minted") {
        throw new ForgeApiConfigError("mode-not-minted", `forge: a ${grant.mode} grant does not mint a token, so it has no mint scopes.`);
      }
      if (grant.preset === "none") {
        throw new ForgeApiConfigError("preset-none-needs-no-token", 'forge: preset "none" grants no scopes, so a minted token cannot be made for it.');
      }
      return this.scopesFor(grant.preset);
    },
    scopesFor(preset) {
      if (preset === "none") {
        throw new Error('forge: preset "none" has no scopes; a minted token needs a preset that grants some.');
      }
      return [...SCOPES[preset]];
    },
  };
}
