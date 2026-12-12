/**
 * Whether `url` names a database a destructive test script may use: the local test Postgres on
 * loopback:5434 (CLAUDE.md), or the CI job's own Postgres service, whose address differs per host
 * (a random port on GitHub, the service name on the forge). The workflow marks that service with
 * AGENTPOD_CI_DATABASE=1. Either way the database must be `agentpod`.
 */
export function isIsolatedTestDatabase(
  url: string | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  let database: URL;
  try {
    database = new URL(url ?? "");
  } catch {
    return false;
  }
  if (database.pathname !== "/agentpod") return false;
  if (env.AGENTPOD_CI_DATABASE === "1") return true;
  return ["127.0.0.1", "localhost"].includes(database.hostname) && database.port === "5434";
}
