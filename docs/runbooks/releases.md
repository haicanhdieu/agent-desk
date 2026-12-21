# Releases

How Agent Desk versions are cut, published and consumed. `main` stays the development branch and keeps taking in-progress work; a release is a version tag on a `main` commit that passed CI, with images published for that tag. People who want a stable Agent Desk pin a version, never `main`.

**Applies to:** maintainers cutting or fixing a release, and anyone installing one. Rules for commits and PR titles are in [git-workflow.md](../conventions/git-workflow.md); the decision is in [ADR-0113](../adr/0113-build-ci-and-deployment.md).

## How it works

- One version covers the whole platform: `api`, `worker`, `web`, the `runner` image and every plugin ship together, because the plugins are built into the images.
- [release-please](https://github.com/googleapis/release-please) runs on every push to `main` (`.github/workflows/release.yml`). It keeps one release PR open, titled `chore: release X.Y.Z`, that updates `CHANGELOG.md`, `version.txt` and `.release-please-manifest.json`.

The next version comes from the Conventional Commit titles of the PRs merged since the last release. Before 1.0:

| Merged since the last release                    | Next version      |
| ------------------------------------------------ | ----------------- |
| `fix:` or `feat:` only                           | 0.1.0 → 0.1.1     |
| any `type!:` or a `BREAKING CHANGE:` footer      | 0.1.0 → 0.2.0     |
| only `chore`, `docs`, `test`, `ci` or `refactor` | no release PR yet |

From 1.0 on it is plain semver: `fix` → patch, `feat` → minor, breaking → major. To force a number, put `Release-As: X.Y.Z` in the body of a commit merged to `main`.

Merging the release PR tags that commit `vX.Y.Z`, creates the GitHub Release with the changelog, then builds, smoke-tests and pushes the images to the GitHub container registry. The images are linux/arm64 only for now.

| Image                                   | Tags                                                |
| --------------------------------------- | --------------------------------------------------- |
| `ghcr.io/haicanhdieu/agent-desk-api`    | `X.Y.Z`, `X.Y`, and `latest` for the newest release |
| `ghcr.io/haicanhdieu/agent-desk-worker` | same                                                |
| `ghcr.io/haicanhdieu/agent-desk-web`    | same                                                |
| `ghcr.io/haicanhdieu/agent-desk-runner` | same                                                |

## One-time setup

1. Create a GitHub App for releases (or reuse a maintainers' App) with **Contents: read and write** and **Pull requests: read and write**, and install it on this repository. It must be an App: a PR opened with the workflow's own token does not start `ci.yml`, so the release PR could never pass `gate / ci-passed`.
2. In the repository settings, add the variable `RELEASE_APP_ID` (the App's id) and the secret `RELEASE_APP_PRIVATE_KEY` (its private key). Until `RELEASE_APP_ID` is set, the release workflow skips itself.
3. After the first release, open each of the four packages under the repository's **Packages** and set its visibility to public, so people can pull without signing in.
4. Branch and tag rules: `gate / ci-passed` is required on `main` and on `release/*`; `v*` tags cannot be moved or deleted; `release/*` branches cannot be deleted or force-pushed.

## Cut a release

1. Merge work to `main` as usual, with Conventional Commit PR titles.
2. Open the release PR (`chore: release X.Y.Z`). Read the version and the changelog. Edit the changelog text in the PR if you want; don't change the version by hand (use `Release-As:` instead).
3. Wait for `gate / ci-passed`, then squash-merge it.
4. Check the `release` workflow run: `release / version`, one `release / image` job per image, then `release / notes`. The GitHub Release lists the image references.

## Fix a released version

Fix forward on `main` first; a release line only gets fixes that are already on `main`.

1. Land the fix on `main` as a `fix:` PR.
2. If the release line has no branch yet, create it from its tag: `git push origin vX.Y.0:refs/heads/release/X.Y`.
3. Cherry-pick the fix onto a branch from `release/X.Y` and open a PR into `release/X.Y` with the same `fix:` title.
4. After it merges, release-please opens `chore: release X.Y.Z+1` against `release/X.Y`. Merge it to tag and publish. `latest` moves only if this is the newest version overall.

A fix release MUST NOT add a database migration (migration files are ordered, and the next minor would carry a different one with the same number). If a fix needs a migration, ship it in the next minor release instead.

## Install or upgrade a release

1. Pick a version from the [releases page](https://github.com/haicanhdieu/agent-desk/releases). For source, `git clone --branch vX.Y.Z https://github.com/haicanhdieu/agent-desk.git`.
2. Use the four images at the same version, and set `RUNNER_IMAGE` to the runner image of that version. Pin `X.Y.Z` for a fixed version, or `X.Y` to pick up fix releases of that line.
3. Before starting the new `api` and `worker`, run the migration from the new `api` image (`node --import tsx src/migrate.ts`, [platform-setup.md](platform-setup.md)). Migrations are forward-only, so you can skip versions when upgrading, but you cannot go back to an older version after migrating.
4. Runs in progress survive a worker upgrade: workflow changes are guarded with Temporal `patched()`. A guard is removed only after the release that added it has shipped, so upgrade one minor version at a time if you need in-flight runs to finish.

## Troubleshooting

| Symptom                                                 | Fix                                                                                                            |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| No release PR appears after merging to `main`           | Only `feat`, `fix`, `perf` and breaking changes start one. Check that `RELEASE_APP_ID` is set.                 |
| The release PR has no CI checks                         | It was opened with the wrong token. Check the App is installed on the repo with the permissions above.         |
| `release / version` fails with a 401 or 404 for the App | The private key or App id is wrong, or the App isn't installed on this repository.                             |
| An image push fails with `denied`                       | The package exists but is not linked to this repo: in its package settings, give this repository write access. |
| `docker pull` asks for credentials                      | The package is still private: set it to public (setup step 3).                                                 |
