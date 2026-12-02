---
name: safely-upgrade-dependencies
description: Upgrade every dependency of the repo that is safe to upgrade (released at least a week ago, no known vulnerability, low risk of regressions after reading its changelog), then run all checks. Use when the user asks to upgrade, bump or update dependencies, or invokes /safely-upgrade-dependencies.
---

# Safely upgrade dependencies

Upgrade every dependency that passes **all three gates**. For each one that fails a gate, take
the newest version that passes them all, or keep the current version. Record every decision.

1. **Age.** The version was published at least 7 days ago. pnpm enforces this for npm
   (`minimumReleaseAge: 10080` in `pnpm-workspace.yaml`); apply the same rule by hand to Gradle,
   Docker images and GitHub Actions.
2. **No known vulnerability** in the target version (see "Vulnerabilities").
3. **Low regression risk.** You read the changelog of every version between the current and the
   target version, and nothing in it can break how *this repo* uses the package (see
   "Changelogs").

## Setup

Follow `AGENTS.md` ("Git"): work in your own worktree and branch, `git reset --hard master`,
then link dependencies with
`COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm install --offline --frozen-lockfile`.
Write long command output to files in your scratchpad, not `| tail`.

## What is in scope

| Ecosystem | Where | List outdated |
| --- | --- | --- |
| npm (pnpm workspace) | every `package.json` in `apps/`, `packages/`, `services/`, `tools/`, `e2e`, the root | `corepack pnpm outdated -r --format json` |
| Gradle (mobile app) | `apps/mobile/gradle/libs.versions.toml`, `apps/mobile/gradle/wrapper` | Maven Central / Google Maven metadata |
| Docker base images | `services/*/Dockerfile`, `infra/postgres/Dockerfile` (tag **and** `@sha256` digest) | Docker Hub tags |
| GitHub Actions | `.github/workflows/*.yml`, `.github/actions/` (pinned by SHA, with a `# vX.Y.Z` comment) | `gh api repos/<owner>/<repo>/releases` |

Special cases. Don't upgrade these here; list them in the response instead:

- **`playwright-core` and the Playwright packages that must match it.** The weekly
  `browser-update.yml` workflow bumps them with `scripts/bump-playwright.mjs`, because they
  decide the Chromium the app ships.
- **Packages with a file in `patches/`** (`patchedDependencies` in `pnpm-workspace.yaml`). An
  upgrade needs the patch remade and reviewed; do it only when the patch still applies cleanly
  and the changelog does not touch the patched code. Otherwise skip it.
- **Node itself** (`.nvmrc`, `engines`, the `node:` Docker images): keep the major version.
  Minor and patch upgrades are fine; keep `.nvmrc` and the Docker images on the same version.
- **`models_warningUpdatingThisWillChangeItInAllClientsOnPushToMaster.json`**: not a
  dependency. Never touch it.

Default rule for semver: patch and minor upgrades are candidates. A major upgrade is a candidate
only when its migration guide lists nothing that this repo uses (grep for every removed or
changed API). When in doubt, skip the major and take the newest minor of the current major.

## Age

`npm view <pkg> time --json` gives the publish date of each version. Take the newest version
that is ≥ 7 days old and not a prerelease. `pnpm` refuses younger versions, so an install
failure about `minimumReleaseAge` means you picked a version that is too new.

## Vulnerabilities

Check the **target** version, not only the current one:

- `corepack pnpm audit --json` after the upgrade (whole tree, transitive dependencies
  included).
- For each upgraded package, query OSV:
  `curl -s https://api.osv.dev/v1/query -d '{"package":{"name":"<pkg>","ecosystem":"npm"},"version":"<ver>"}'`
  (`"Maven"` for Gradle libraries). An empty object means no known advisory.
- For GitHub Actions and Docker images, read the GitHub security advisories of the source repo
  (`gh api repos/<owner>/<repo>/security-advisories`).

If the target version has an advisory, take the newest version without one. If the *current*
version has an advisory and the fix is in a version that fails another gate, say so in the
response: the user must decide.

## Changelogs

For each candidate, read every release between the current and the target version:

1. Find the changelog: GitHub releases (`gh release list -R <owner>/<repo>` and
   `gh release view <tag> -R <owner>/<repo>`), `CHANGELOG.md` in the repo or the package
   tarball, or the project's docs site. `npm view <pkg> repository.url` gives the repo.
2. If there is no changelog, read the code diff: `npm diff --diff=<pkg>@<old> --diff=<pkg>@<new>`.
   Skip the upgrade when the diff is too large to judge.
3. Grep how this repo uses the package (`rg "from '<pkg>" --glob '!**/node_modules/**'`, plus
   config files) and compare it with every breaking change, deprecation, changed default,
   dropped platform (Windows, Linux, macOS, Android, Node 24) and changed peer dependency.

Mark the upgrade as risky (and skip it, or take an older version) when a change touches
something the repo uses, changes a default the repo relies on, or the changelog says "behavior
change" without enough detail to rule it out.

Take more care with packages that the shipped apps bundle or that run on users' machines:
`electron`, `electron-builder`, the agent runtime (`@earendil-works/*`), `koffi`, cryptography,
TLS and certificate libraries, the Kotlin/Compose/AGP stack. Types-only and dev tools (`@types/*`,
`knip`, `biome`) are lower risk, but a new Biome or TypeScript version can add errors: fix the
code only when the fix is small and mechanical; otherwise skip the upgrade.

There are many packages, so you can read the changelogs in parallel: give each subagent a batch
of packages, the current and target versions, and these three gates, and ask it for a verdict
and the evidence for each package. Verify each "risky" verdict yourself before you act on it.

## Apply

- npm: edit the ranges in each `package.json` (keep the existing range style, `^` or exact), or
  use `corepack pnpm update -r <pkg>@<version>`. Then `corepack pnpm install` (it needs the
  network, so not `--offline`) and `corepack pnpm dedupe`. Commit the lockfile with the
  manifests.
- Keep packages that must match at the same version (for example a framework and its plugins,
  `@types/node` and the Node major version).
- Gradle: edit `libs.versions.toml`; for the wrapper, run `./gradlew wrapper --gradle-version <v>`
  in `apps/mobile`.
- Docker and Actions: update the tag or version comment **and** the pinned digest or SHA
  together.
- Commit in small groups (for example one commit per ecosystem, and a separate commit for each
  major upgrade), so one upgrade can be reverted alone.

## Checks

Run all of these in the worktree, and save the output of each to a file:

1. `corepack pnpm exec biome ci .`
2. `corepack pnpm typecheck`
3. `corepack pnpm knip`
4. `corepack pnpm design:colors:check`
5. `corepack pnpm test`
6. `corepack pnpm build`
7. `corepack pnpm e2e` (after the desktop build)
8. `node --test scripts/store-submissions.test.mjs scripts/ci-gate.test.mjs`
9. When `electron`, `playwright-core` or other launch-related packages changed: the headed
   checks from `AGENTS.md` (`SA_TEST_HEADED=1 corepack pnpm --filter @sa/browser test`, and
   `corepack pnpm e2e --project parity`).
10. When Gradle changed: `./gradlew --console=plain :shared:testAndroidHostTest :androidApp:assembleDebug :androidApp:lintDebug`
    in `apps/mobile` (needs the Android SDK; say so if it is missing).
11. When a Dockerfile changed: `docker build` that service.
12. For renderer UI dependencies (React, Tailwind, Radix…): a web-preview screenshot
    (`corepack pnpm --filter @sa/desktop preview:web`).

If a check fails, find the upgrade that causes it (revert one group at a time), then either
fix it with a small change or drop that upgrade and record why. Run the same check on `master`
to tell new failures from failures that were there before. A Mac can't run CI's Windows and
Linux jobs: say so in the response.

When all checks pass, merge into `master` as `AGENTS.md` says (fast-forward, remove the
worktree, delete the branch). Never push.

## Response

Keep it tweet-sized: how many dependencies you upgraded, the checks you ran and whether they
passed, and the dependencies you skipped or held back, each with a few words on why
(too new, advisory, breaking change in X, patched, handled by `browser-update.yml`). The user
asks follow-up questions for details.
