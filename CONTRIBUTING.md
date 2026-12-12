# Contributing

AgentPod lives on the workspace forge, where its pull requests and their checks run. The GitHub
copy, https://github.com/SuperJackfruitLabs/agentpod, carries `main` and the `v*` tags; its Actions
run `main` (the staging deploy), the tags (production and the release assets) and the schedules.

> The repository moved owner on 2026-08-14. Roughly forty
> `github.com/rakeshgangwar/agentpod` URLs remain in the docs, the console, the landing site
> and — load-bearingly — the node-agent's self-update and install paths. They all still
> resolve today (GitHub redirects a transfer permanently; the release-asset download was
> verified at HTTP 200 on 2026-08-14), so nothing is broken. Sweeping them is its own change:
> the self-update path verifies downloads against `SHA256SUMS`, so it must be re-verified on
> a real host, not just find-and-replaced.

## Branch flow

Trunk-based. Work lands on **`main`** through a short-lived branch and a pull request on the forge,
gated by the CI jobs (`contract`, `hub`, `node-agent`, `console`, `worker` and the rest of
`.github/workflows/ci.yml`; `check` is the run's verdict). Nothing pushes straight to `main`.

- The operator merges with the forge's merge button, which rebases: each commit lands as written, under its author's name. Keep one commit per item.
- `develop` is no longer the integration branch. It remains as a historical ref; don't branch from it.
- Tagging `v*` on `main` runs the shared release workflow (`release.yml`, settings in `.github/release-config.json`), which deploys the hub and console and publishes the node-agent and fleet binaries, `install.sh`, `install-fleet.sh`, the systemd unit, and `SHA256SUMS` as release assets. A release missing any asset breaks node-agent self-update, which verifies against `SHA256SUMS` — check the release is complete before announcing it.

## Docs move with the code

Two checks hold the docs to the code:

- **Completeness** (`apps/hub/tests/unit/docs-claims.test.ts`, in the `hub` job). Every hub route,
  setting, Matrix or relay event type and push event must be named in a current doc (`docs-site/`,
  the runbooks in `docs/`, a README) or listed in `docs/undocumented-baseline.json`. The list only
  shrinks: document something on it and the test asks you to take it off.
- **Docs touched?** (`.github/workflows/docs-touched.yml`, rules in `scripts/docs-touched.mjs`). A PR
  that changes a public-surface file (hub routes, settings, MCP tools, push subscriptions, the
  contract package, the CLIs) must change a doc too, or carry the `no-docs-needed` label when
  nothing a reader sees changed. Adding to the baseline does not count as a doc.

## Commit style

Conventional-commit prefixes, scoped by area — match `git log`:

```
feat(node-agent): …
fix(hub): …
fix(console): …
ci(release-node-agent): …
docs: …
test(console): …
```

## Before you push

Run the suites for whatever you touched (see [TESTING.md](TESTING.md) for details and environment requirements):

```bash
cd apps/hub && bun test          # needs the test postgres — see TESTING.md
cd apps/node-agent && go test -race ./...
cd apps/console && pnpm check && pnpm test
```

And the lint ratchets, which may only fall ([docs/contributor/code-quality.md](docs/contributor/code-quality.md)):

```bash
pnpm lint:ts                     # oxlint, type-aware; --update after a cleanup
pnpm lint:go                     # golangci-lint v2.15.0 on the node-agent; --update after a cleanup
```

## Deployment

Operators: see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) (hub/VPS + console/Cloudflare Pages) and [docs/OPERATING.md](docs/OPERATING.md) (day-2 operations).
