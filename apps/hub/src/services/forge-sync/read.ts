/**
 * The forge's current state, as `planForgeSync` wants it: org repos (with the `agents-closed` topic
 * and the names of their branch protection rules), teams with their members and repos, and the
 * Actions secret NAMES per repo (never a value).
 *
 * Any failure throws a message that names the call and its HTTP status, never a body: the caller
 * answers 503 and applies nothing.
 */
import { forgeCall, type FetchLike, type ForgeConfig } from "../forge";
import type { ForgeRepo, ForgeState } from "./plan";

const PAGE = 50;
const PAGES_MAX = 200;
export const CLOSED_TOPIC = "agents-closed";

const enc = encodeURIComponent;

async function pages(cfg: ForgeConfig, path: string, what: string, f: FetchLike, emptyOn404 = false): Promise<unknown[]> {
  const out: unknown[] = [];
  for (let page = 1; page <= PAGES_MAX; page++) {
    const res = await forgeCall(cfg, "GET", `${path}${path.includes("?") ? "&" : "?"}page=${page}&limit=${PAGE}`, f);
    if (res.status === 404 && emptyOn404) return out;
    if (res.status !== 200) throw new Error(`forge: reading ${what} failed (HTTP ${res.status}).`);
    if (!Array.isArray(res.body)) throw new Error(`forge: ${what} was unreadable.`);
    // Only an empty page ends a listing: a forge may cap the page size below the limit asked for.
    if (res.body.length === 0) return out;
    out.push(...res.body);
  }
  throw new Error(`forge: ${what} did not end within ${PAGES_MAX} pages.`);
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object";
const rec = (v: unknown): Record<string, unknown> => (isObject(v) ? v : {});

/** The organization's repositories, each with its `agents-closed` flag (the part of the state grants expand over). */
export async function readForgeRepos(cfg: ForgeConfig, org: string, fetchImpl: FetchLike = fetch): Promise<ForgeRepo[]> {
  const repoRows = await pages(cfg, `/orgs/${enc(org)}/repos`, "the organization's repositories", fetchImpl);
  const repos: ForgeRepo[] = [];
  for (const raw of repoRows) {
    const r = rec(raw);
    const name = str(r.full_name);
    if (!name) throw new Error("forge: a repository came back without a name.");
    let topics = r.topics;
    if (!Array.isArray(topics)) {
      const res = await forgeCall(cfg, "GET", `/repos/${name.split("/").map(enc).join("/")}/topics`, fetchImpl);
      if (res.status !== 200) throw new Error(`forge: reading the topics of a repository failed (HTTP ${res.status}).`);
      topics = rec(res.body).topics;
    }
    repos.push({ name, closed: Array.isArray(topics) && topics.includes(CLOSED_TOPIC) });
  }
  return repos;
}

/** The names of a repository's branch protection rules. The forge answers the whole list at once, unpaged. */
async function readProtections(cfg: ForgeConfig, repo: string, fetchImpl: FetchLike): Promise<string[]> {
  const res = await forgeCall(cfg, "GET", `/repos/${repo.split("/").map(enc).join("/")}/branch_protections`, fetchImpl);
  if (res.status !== 200) throw new Error(`forge: reading the branch protections of a repository failed (HTTP ${res.status}).`);
  if (!Array.isArray(res.body)) throw new Error("forge: the branch protections of a repository were unreadable.");
  return res.body.map((p) => str(rec(p).rule_name)).filter((n): n is string => n !== null);
}

export async function readForgeState(cfg: ForgeConfig, org: string, fetchImpl: FetchLike = fetch): Promise<ForgeState> {
  const repos: ForgeState["repos"] = [];
  for (const r of await readForgeRepos(cfg, org, fetchImpl)) repos.push({ ...r, protections: await readProtections(cfg, r.name, fetchImpl) });

  const teams: ForgeState["teams"] = [];
  for (const raw of await pages(cfg, `/orgs/${enc(org)}/teams`, "the organization's teams", fetchImpl)) {
    const t = rec(raw);
    const name = str(t.name);
    if (typeof t.id !== "number" || !name) throw new Error("forge: a team came back without an id or name.");
    const permission = t.permission === "owner" || t.permission === "admin" ? "owner" : t.permission === "write" ? "write" : "read";
    const members = (await pages(cfg, `/teams/${t.id}/members`, `the members of team ${name}`, fetchImpl))
      .map((m) => str(rec(m).login))
      .filter((m): m is string => m !== null);
    const teamRepos = (await pages(cfg, `/teams/${t.id}/repos`, `the repositories of team ${name}`, fetchImpl))
      .map((r) => str(rec(r).full_name))
      .filter((r): r is string => r !== null);
    teams.push({ id: t.id, name, permission, includesAll: t.includes_all_repositories === true, members, repos: teamRepos });
  }

  const secrets: ForgeState["secrets"] = [];
  for (const r of repos) {
    const raw = await pages(cfg, `/repos/${r.name.split("/").map(enc).join("/")}/actions/secrets`, "the secret names of a repository", fetchImpl, true);
    const names = raw.map((x) => str(rec(x).name)).filter((n): n is string => n !== null);
    if (names.length) secrets.push({ repo: r.name, names });
  }
  return { org, repos, teams, secrets };
}
