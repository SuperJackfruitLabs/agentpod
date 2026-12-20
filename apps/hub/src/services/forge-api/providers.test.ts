import { describe, expect, test } from "bun:test";

import type { ForgeApiMode, ForgeApiPreset, ForgeApiProvider } from "@agentpod/contract";

import type { FetchLike } from "../forge/agent-account";
import { ForgeApiConfigError } from "./errors";
import { REPO_LIMITED_SCOPES, tokenName } from "./forgejo";
import { getProvider, splitRepo, type ForgeGrantRef } from "./providers";

const cfg = { baseUrl: "https://forge.test", adminToken: "c0ffee".repeat(6) + "abcd" };
const SECRET = "5ec0de".repeat(6) + "beef";

function grant(over: Partial<ForgeGrantRef> = {}): ForgeGrantRef {
  return {
    id: "g1",
    provider: "forgejo" as ForgeApiProvider,
    instance: "https://forge.test",
    mode: "minted" as ForgeApiMode,
    account: "coder-elm",
    expectedLogin: null,
    preset: "read" as ForgeApiPreset,
    repositories: ["Org/repo"],
    generation: 1,
    ...over,
  };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

/** The only scopes Forgejo accepts on a token limited to specific repositories. */
const REPO_SCOPES = new Set(["read:repository", "write:repository", "read:issue", "write:issue"]);

function scripted(responses: Array<[number, unknown]>) {
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const [status, body] = responses.shift() ?? [500, {}];
    calls.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify(body), { status });
  };
  return { fetchImpl, calls };
}

describe("forgejo provider", () => {
  const p = (fetchImpl?: FetchLike) => getProvider("forgejo", { cfg, fetchImpl });

  test("modes", () => expect(p().modes).toEqual(["minted", "supplied"]));

  test("mint sends scopes and repositories as {owner,name} objects and returns the sha1 as secret", async () => {
    const { fetchImpl, calls } = scripted([[201, { id: 9, name: "agentpod-g1-g1", sha1: SECRET }]]);
    const out = await p(fetchImpl).mint!("coder-elm", {
      name: "agentpod-g1-g1",
      scopes: ["read:repository"],
      repositories: [{ owner: "Org", name: "repo" }],
    });
    expect(out).toEqual({ id: 9, name: "agentpod-g1-g1", secret: SECRET });
    expect(calls[0]!.url).toBe("https://forge.test/api/v1/admin/users/coder-elm/tokens");
    const sent = calls[0]!.body as Record<string, unknown>;
    expect(sent.scopes).toEqual(["read:repository"]);
    expect(sent.repositories).toEqual([{ owner: "Org", name: "repo" }]);
    expect(sent.name).toBe("agentpod-g1-g1");
  });

  test("mint without repositories throws before any request", async () => {
    const { fetchImpl, calls } = scripted([[201, { id: 1, name: "n", sha1: SECRET }]]);
    await expect(
      p().mint!("coder-elm", { name: "n", scopes: ["read:repository"], repositories: [] }),
    ).rejects.toThrow(/repositor/i);
    expect(calls.length).toBe(0);
  });

  test("mint error messages never include a response body or the token", async () => {
    // The stub checks the admin token really is sent, then reflects it AND the minted secret back
    // in the error body, the way a forge that echoes the request would.
    const fetchImpl: FetchLike = async (_url, init) => {
      const auth = (init?.headers as Record<string, string>).Authorization;
      expect(auth).toBe(`token ${cfg.adminToken}`);
      return new Response(JSON.stringify({ message: `body-marker ${auth} ${SECRET}` }), { status: 400 });
    };
    const err = await p(fetchImpl)
      .mint!("coder-elm", { name: "n", scopes: ["read:repository"], repositories: [{ owner: "o", name: "r" }] })
      .catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    const text = String((err as Error).message) + String((err as Error).stack ?? "");
    expect(text).toContain("400");
    expect(text).not.toContain("body-marker");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(cfg.adminToken);
  });

  test("mint returns id undefined when forge sends none, never a fake 0", async () => {
    const { fetchImpl } = scripted([[201, { name: "n", sha1: SECRET }]]);
    const out = await p(fetchImpl).mint!("coder-elm", {
      name: "n",
      scopes: ["read:repository"],
      repositories: [{ owner: "o", name: "r" }],
    });
    expect(out.id).toBeUndefined();
    expect(out.name).toBe("n");
  });

  test("mintScopes gives the preset's scopes for a minted grant", () => {
    expect(p().mintScopes(grant({ preset: "issues" }))).toEqual(["read:repository", "write:issue"]);
  });

  test("mintScopes refuses a supplied grant with a typed error (supplied never mints)", () => {
    const err = (() => {
      try {
        p().mintScopes(grant({ mode: "supplied", expectedLogin: "m", preset: "none" }));
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(ForgeApiConfigError);
    expect((err as ForgeApiConfigError).code).toBe("mode-not-minted");
    expect((err as ForgeApiConfigError).status).toBe(422);
  });

  test("mintScopes refuses minted + none with a typed error", () => {
    const err = (() => {
      try {
        p().mintScopes(grant({ preset: "none" }));
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(ForgeApiConfigError);
    expect((err as ForgeApiConfigError).code).toBe("preset-none-needs-no-token");
    expect((err as ForgeApiConfigError).status).toBe(422);
  });

  test("scopesFor each preset", () => {
    const g = (preset: ForgeApiPreset) => p().scopesFor(preset);
    expect(g("read")).toEqual(["read:repository"]);
    expect(g("issues")).toEqual(["read:repository", "write:issue"]);
    expect(g("pull-requests")).toEqual(["read:repository", "write:issue", "write:repository"]);
    expect(g("maintain")).toEqual(["write:repository", "write:issue"]);
  });

  test("none is refused for minted mode", () => {
    expect(() => p().scopesFor("none")).toThrow(/none/);
  });

  test("revoke deletes by name and treats 404 as success", async () => {
    const a = scripted([[404, { message: "no" }]]);
    await p(a.fetchImpl).revoke!("coder-elm", { name: "tok" });
    expect(a.calls[0]!.method).toBe("DELETE");
    expect(a.calls[0]!.url).toBe("https://forge.test/api/v1/admin/users/coder-elm/tokens/tok");
    const b = scripted([[500, { message: SECRET }]]);
    const err = await p(b.fetchImpl).revoke!("coder-elm", { name: "tok" }).catch((e) => e);
    expect(String(err)).toContain("500");
    expect(String(err)).not.toContain(SECRET);
  });

  test("listTokens pages GET /admin/users/{u}/tokens and keeps id, name and last eight only", async () => {
    const page1 = Array.from({ length: 50 }, (_, i) => ({ id: i, name: `agentpod-x-g${i}`, token_last_eight: "abcd1234", sha1: SECRET }));
    // A short page is not the end (a forge may cap page size below the limit asked); an empty one is.
    const a = scripted([
      [200, page1],
      [200, [{ id: 99, name: "laptop", token_last_eight: "zzzz9999" }]],
      [200, []],
    ]);
    const out = await p(a.fetchImpl).listTokens!("coder-elm");
    expect(a.calls.map((c) => [c.method, c.url])).toEqual([
      ["GET", "https://forge.test/api/v1/admin/users/coder-elm/tokens?page=1&limit=50"],
      ["GET", "https://forge.test/api/v1/admin/users/coder-elm/tokens?page=2&limit=50"],
      ["GET", "https://forge.test/api/v1/admin/users/coder-elm/tokens?page=3&limit=50"],
    ]);
    expect(out.length).toBe(51);
    expect(out[50]).toEqual({ id: 99, name: "laptop", lastEight: "zzzz9999" });
    expect(JSON.stringify(out)).not.toContain(SECRET);
    const b = scripted([[403, { message: SECRET }]]);
    const err = await p(b.fetchImpl).listTokens!("coder-elm").catch((e) => e);
    expect(String(err)).toContain("403");
    expect(String(err)).not.toContain(SECRET);
  });

  test("token name is unique per generation", () => {
    expect(tokenName(grant({ generation: 1 }))).toBe("agentpod-g1-g1");
    expect(tokenName(grant({ generation: 2 }))).toBe("agentpod-g1-g2");
    expect(tokenName(grant({ generation: 1 }))).not.toBe(tokenName(grant({ generation: 2 })));
  });

  test("expectedIdentity: account for minted, declared login for supplied", () => {
    expect(p().expectedIdentity(grant())).toBe("coder-elm");
    expect(p().expectedIdentity(grant({ mode: "supplied", expectedLogin: "machine" }))).toBe("machine");
    expect(() => p().expectedIdentity(grant({ mode: "supplied", expectedLogin: null }))).toThrow(/login/i);
  });
});

describe("github provider", () => {
  const p = () => getProvider("github");

  test("github has no mint or revoke; modes app and supplied", () => {
    expect(p().mint).toBeUndefined();
    expect(p().revoke).toBeUndefined();
    expect(p().modes).toEqual(["app", "supplied"]);
  });

  test("expectedIdentity: slug[bot] for app, declared login for supplied", () => {
    expect(p().expectedIdentity(grant({ provider: "github", mode: "app", expectedLogin: "my-app" }))).toBe("my-app[bot]");
    expect(() => p().expectedIdentity(grant({ provider: "github", mode: "app", expectedLogin: null }))).toThrow();
    expect(() => p().expectedIdentity(grant({ provider: "github", mode: "app", expectedLogin: "my-app[bot]" }))).toThrow(/bot/);
    expect(p().expectedIdentity(grant({ provider: "github", mode: "supplied", expectedLogin: "octo" }))).toBe("octo");
    expect(() => p().expectedIdentity(grant({ provider: "github", mode: "supplied", expectedLogin: null }))).toThrow();
  });

  test("mintScopes is a typed refusal: github never mints", () => {
    expect(() => p().mintScopes(grant({ provider: "github", mode: "app", expectedLogin: "a" }))).toThrow(
      ForgeApiConfigError,
    );
  });

  test("scopesFor returns []", () => {
    expect(p().scopesFor("maintain")).toEqual([]);
  });
});

describe("getProvider", () => {
  test("gitea and bitbucket are specified but not built", () => {
    expect(() => getProvider("gitea")).toThrow(/provider not supported yet/);
    expect(() => getProvider("bitbucket")).toThrow(/provider not supported yet/);
  });
});

describe("splitRepo", () => {
  test("splits owner/name", () => expect(splitRepo("Org/repo")).toEqual({ owner: "Org", name: "repo" }));
  for (const bad of ["", "repo", "a/b/c", "/b", "a/", "/"]) {
    test(`rejects ${JSON.stringify(bad)}`, () => expect(() => splitRepo(bad)).toThrow());
  }
});

describe("checkToken (hub-side validity check before sealing)", () => {
  const REPOS = ["Org/repo", "Org/other"];

  /** The forgejo provider's check, against the given fetch. */
  function check(fetchImpl: FetchLike, repositories: string[] = REPOS) {
    const provider = getProvider("forgejo", { cfg, fetchImpl });
    if (!provider.checkToken) throw new Error("forgejo: checks its tokens");
    return provider.checkToken("coder-elm", SECRET, repositories);
  }

  /**
   * A fake forge for the check. `GET /api/v1/user` answers 200 with the account, as a forge would
   * for a token holding `read:user`: a check that still called it would pass every test below
   * that expects a failure, so each of those fails if the check goes back to `/user`.
   */
  function forge(opts: { repoStatus?: number; listed?: unknown[] } = {}) {
    const seen: { method: string; path: string; auth: string }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const u = new URL(url);
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      seen.push({ method: init?.method ?? "GET", path: u.pathname, auth });
      if (u.pathname === "/api/v1/user") return reply(200, { login: "coder-elm", id: 3 });
      if (u.pathname === "/api/v1/repos/Org/repo") {
        const status = opts.repoStatus ?? 200;
        return reply(status, status === 200 ? { full_name: "Org/repo" } : { message: `body-marker ${auth}` });
      }
      if (u.pathname === "/api/v1/admin/users/coder-elm/tokens") {
        if (u.searchParams.get("page") !== "1") return reply(200, []);
        return reply(200, opts.listed ?? [{ id: 7, name: "agentpod-g1-g2", token_last_eight: SECRET.slice(-8) }]);
      }
      return reply(404, { message: "not found" });
    };
    return { fetchImpl, seen };
  }

  test("forgejo: the token reads its first repository and its last eight are on the account", async () => {
    const f = forge({ listed: [{ id: 1, name: "laptop", token_last_eight: "zzzz9999" }, { id: 7, name: "agentpod-g1-g2", token_last_eight: SECRET.slice(-8) }] });
    const out = await check(f.fetchImpl);
    expect(out).toEqual({ login: "coder-elm" });
    expect(f.seen).toEqual([
      { method: "GET", path: "/api/v1/repos/Org/repo", auth: `token ${SECRET}` },
      { method: "GET", path: "/api/v1/admin/users/coder-elm/tokens", auth: `token ${cfg.adminToken}` },
      { method: "GET", path: "/api/v1/admin/users/coder-elm/tokens", auth: `token ${cfg.adminToken}` },
    ]);
  });

  for (const status of [401, 403, 404]) {
    test(`forgejo: a ${status} on the repository read fails the check, naming only the status`, async () => {
      const f = forge({ repoStatus: status });
      const err = await check(f.fetchImpl).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      const text = String(err.message) + String(err.stack ?? "");
      expect(text).toContain(String(status));
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain("body-marker");
    });
  }

  test("forgejo: no token on the account with the secret's last eight is a wrong identity", async () => {
    const f = forge({ listed: [{ id: 1, name: "laptop", token_last_eight: "zzzz9999" }, { id: 2, name: "agentpod-g1-g1" }] });
    const err = await check(f.fetchImpl).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toMatch(/wrong identity/);
    expect(String(err.message) + String(err.stack ?? "")).not.toContain(SECRET);
    expect(String(err.message)).not.toContain(SECRET.slice(-8));
  });

  test("forgejo: a refused token listing fails the check with its status", async () => {
    const fetchImpl: FetchLike = async (url) =>
      new URL(url).pathname.startsWith("/api/v1/admin/") ? reply(403, { message: SECRET }) : reply(200, { login: "coder-elm" });
    const err = await check(fetchImpl).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toContain("403");
    expect(String(err.message) + String(err.stack ?? "")).not.toContain(SECRET);
  });

  test("forgejo: a check with no repository is refused before any request", async () => {
    const f = forge();
    const err = await check(f.fetchImpl, []).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(f.seen).toEqual([]);
  });

  test("forgejo: a network error carrying the token is scrubbed", async () => {
    const fetchImpl: FetchLike = async () => {
      throw new Error(`connect failed token ${SECRET}`);
    };
    const err = await check(fetchImpl).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err.message) + String(err.stack ?? "")).not.toContain(SECRET);
  });

  // A rotation mints with `mintScopes` and then runs `checkToken` on the new token
  // (grant-rotate.ts). The fake forge behaves as Forgejo does for a repository-limited token: the
  // mint is refused (400) for any scope outside the repository and issue scopes, and `/user` is
  // refused (403) because such a token cannot hold `read:user`.
  for (const preset of ["read", "issues", "pull-requests", "maintain"] as const) {
    test(`forgejo: a token minted for preset ${preset} is accepted and passes the rotation's own check`, async () => {
      const tokens = new Map<string, { owner: string; name: string; repos: string[] }>();
      const fetchImpl: FetchLike = async (url, init) => {
        const u = new URL(url);
        const owner = /^\/api\/v1\/admin\/users\/([^/]+)\/tokens$/.exec(u.pathname)?.[1];
        if (owner !== undefined && init?.method === "POST") {
          const body: unknown = JSON.parse(typeof init.body === "string" ? init.body : "{}");
          const name = isObject(body) && typeof body.name === "string" ? body.name : "";
          const scopes = isObject(body) && Array.isArray(body.scopes) ? body.scopes : [];
          const repos = isObject(body) && Array.isArray(body.repositories) ? body.repositories.filter(isObject).map((r) => `${String(r.owner)}/${String(r.name)}`) : [];
          if (repos.length > 0 && scopes.some((x) => typeof x !== "string" || !REPO_SCOPES.has(x))) return reply(400, { message: "invalid scope" });
          const sha1 = `${SECRET.slice(0, 30)}${String(tokens.size + 1).padStart(10, "0")}`;
          tokens.set(sha1, { owner, name, repos });
          return reply(201, { id: tokens.size, name, sha1 });
        }
        if (owner !== undefined) {
          if (u.searchParams.get("page") !== "1") return reply(200, []);
          return reply(200, [...tokens.entries()].filter(([, t]) => t.owner === owner).map(([sha1, t], i) => ({ id: i + 1, name: t.name, token_last_eight: sha1.slice(-8) })));
        }
        const tok = tokens.get((new Headers(init?.headers).get("Authorization") ?? "").replace(/^token /, ""));
        if (u.pathname === "/api/v1/user") return reply(tok ? 403 : 401, { message: "no" });
        const repo = /^\/api\/v1\/repos\/([^/]+\/[^/]+)$/.exec(u.pathname)?.[1];
        if (repo !== undefined) {
          if (!tok) return reply(401, { message: "unauthorized" });
          return tok.repos.includes(repo) ? reply(200, { full_name: repo }) : reply(404, { message: "not found" });
        }
        return reply(404, { message: "not found" });
      };
      const provider = getProvider("forgejo", { cfg, fetchImpl });
      if (!provider.mint || !provider.checkToken) throw new Error("forgejo: mints and checks its tokens");
      const g = grant({ preset, generation: 2 });
      const minted = await provider.mint("coder-elm", {
        name: tokenName(g),
        scopes: provider.mintScopes(g),
        repositories: g.repositories.map(splitRepo),
      });
      expect(await provider.checkToken("coder-elm", minted.secret, g.repositories)).toEqual({ login: "coder-elm" });
    });
  }

  test("github: not applicable", async () => {
    const err = await getProvider("github").checkToken!("x", SECRET, ["o/r"]).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toMatch(/not applicable/);
    expect(String(err.message)).not.toContain(SECRET);
  });
});

describe("forgejo scopes on a repository-limited token", () => {
  // Forgejo refuses a mint limited to specific repositories (HTTP 400) when any scope is not a
  // repository or issue scope, so a preset holding one (read:user, say) breaks every mint.
  for (const preset of ["read", "issues", "pull-requests", "maintain"] as const) {
    test(`preset ${preset} holds only repository and issue scopes`, () => {
      const scopes = getProvider("forgejo", { cfg }).scopesFor(preset);
      expect(scopes.length).toBeGreaterThan(0);
      expect(scopes.filter((x) => !REPO_SCOPES.has(x))).toEqual([]);
    });
  }

  test("the documented set is exactly Forgejo's", () => {
    expect([...REPO_LIMITED_SCOPES].toSorted()).toEqual([...REPO_SCOPES].toSorted());
  });
});
