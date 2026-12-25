# Releases

How Agent Desk versions are cut, published and consumed. `main` is the development branch and keeps taking in-progress work. `stable` holds only the main commits a maintainer has promoted, and every release is cut from it, so a release can ship one feature while another merged later stays on main. People who want a stable Agent Desk pin a version (or follow `stable`), never `main`. To try work that is not released yet, use the [images of a `main` commit](#images-of-unreleased-main-commits).

**Applies to:** maintainers cutting or fixing a release or re-running a failed publish, and anyone installing a release or an unreleased build. Rules for commits and PR titles are in [git-workflow.md](../conventions/git-workflow.md); the decision is in [ADR-0113](../adr/0113-build-ci-and-deployment.md).

```
main:    A ── B ── C ── D ...            (feature PRs squash-merge here)
                   │
   promote PRs: C  │   copies only C
                   ▼
stable: v0.1.0 ── C ──► release PR "0.1.1" ──► tag v0.1.1 + images
                        │
   later: promote A, B  │   C is skipped, already there
                        ▼
stable: ... C ── A ── B ──► release PR "0.1.2"
```

## How it works

- One version covers the whole platform: `api`, `worker`, `web`, the `runner` image and every plugin ship together, because the plugins are built into the images.
- Two manual workflows copy main commits onto `stable` and open a PR into it. Both are under **Actions** and run on demand:
  - **promote up to a commit** (`.github/workflows/promote-commit.yml`) takes every main commit up to the one you give that is not on `stable` yet.
  - **promote chosen PRs** (`.github/workflows/promote-prs.yml`) takes only the PRs you list (by number), or `all`.
- Both run `scripts/promote.mjs`. It cherry-picks in main's order with `-x`, so each commit on `stable` records the main commit it came from, and a later promotion skips what is already there. It refuses a promotion that breaks a rule (see below) and only promotes commits whose `gate / ci-passed` passed on main.
- [release-please](https://github.com/googleapis/release-please) runs on every push to `stable` (`.github/workflows/release.yml`), never on `main`. It keeps one release PR open on `stable`, titled `chore: release X.Y.Z`, that updates `CHANGELOG.md`, `version.txt` and `.release-please-manifest.json`. Those three files are only current on `stable`; on `main` they stay at the version `stable` started from.

The next version comes from the Conventional Commit titles that reached `stable` since the last release. Before 1.0:

| Promoted since the last release                  | Next version      |
| ------------------------------------------------ | ----------------- |
| `fix:` or `feat:` only                           | 0.1.0 → 0.1.1     |
| any `type!:` or a `BREAKING CHANGE:` footer      | 0.1.0 → 0.2.0     |
| only `chore`, `docs`, `test`, `ci` or `refactor` | no release PR yet |

From 1.0 on it is plain semver: `fix` → patch, `feat` → minor, breaking → major. To force a number, put `Release-As: X.Y.Z` in the body of a commit that reaches `stable`.

Merging the release PR tags that commit `vX.Y.Z`, creates the GitHub Release with the changelog, then builds, smoke-tests and pushes the images to the GitHub container registry. The images are linux/arm64 only for now.

| Image                                   | Tags                                                |
| --------------------------------------- | --------------------------------------------------- |
| `ghcr.io/haicanhdieu/agent-desk-api`    | `X.Y.Z`, `X.Y`, and `latest` for the newest release |
| `ghcr.io/haicanhdieu/agent-desk-worker` | same                                                |
| `ghcr.io/haicanhdieu/agent-desk-web`    | same                                                |
| `ghcr.io/haicanhdieu/agent-desk-runner` | same                                                |

## Images of unreleased main commits

When `gate / ci-passed` succeeds for a push to `main`, the `publish-main` workflow (`.github/workflows/publish-main.yml`) builds that commit's four images, runs the smoke checks and the broker check on them, and pushes them only if all pass. They are linux/arm64, can be pulled without signing in, and carry the commit in the `org.opencontainers.image.revision` label.

| Image                                   | Tag                              |
| --------------------------------------- | -------------------------------- |
| `ghcr.io/haicanhdieu/agent-desk-api`    | `sha-<full 40-character commit>` |
| `ghcr.io/haicanhdieu/agent-desk-worker` | same                             |
| `ghcr.io/haicanhdieu/agent-desk-web`    | same                             |
| `ghcr.io/haicanhdieu/agent-desk-runner` | same                             |

- **These are unreleased builds.** They have no version number or changelog entry, and `main` can be unstable. To run a stable Agent Desk, use a release.
- **A `sha-` tag never changes** once published, so you can pin it or go back to it. Use all four at the same commit and set `RUNNER_IMAGE` to that commit's runner image. Migrations are forward-only here too: going back to an older commit does not undo them. Moving from a `main` build to a release can be going back too, since `main` may hold migrations the release does not have. Try `main` builds against a throwaway database.
- **Retention:** every `sha-` tag is kept for at least 90 days. There is no automatic cleanup today. Any later cleanup must not delete a version that also has a release tag.
- **Not every commit has images.** A commit whose CI failed has none, and neither does one whose CI run was cancelled.

### Re-run a failed publish

A failed publish is a failed `publish-main / images` job. It does not turn `gate / ci-passed` red, so look under **Actions → publish-main**.

1. Find the failed run: `gh run list --workflow publish-main.yml --status failure`. The commit the list shows may not be the one being published; `gh run view <run-id> --log | grep -m1 'SHA: '` shows that one.
2. Read the failing step and fix an outside cause first (registry outage, package access).
3. Run `gh run rerun <run-id> --failed`, or use **Re-run failed jobs** on the run's page. It builds the same commit again, runs every check again and pushes only the missing tags; tags that exist keep their digest.

GitHub allows a re-run for 30 days. A re-run uses the workflow file of the original run, so if the workflow itself was at fault, the fix only applies to commits published after it lands.

## Promotion rules

- **Order:** commits are always picked in main's order, whatever order you list the PRs in.
- **Migrations:** a promotion that brings a database migration must also bring every earlier main commit with a migration that is not on `stable` yet. Drizzle's migrator only applies a migration newer than the last one applied, so a migration shipped after a later one would be skipped for good. The workflow refuses such a promotion and names the commits to add.
- **Dependencies:** a PR that builds on an earlier PR's code can't go alone. The workflow stops on the conflict and names the earlier main commits not on `stable` that touched the same files. Add them, or wait. A conflict only in an ADR's `Last verified` line doesn't stop it: the picked commit's line is taken.
- **Already there:** a commit already on `stable` is skipped, and one whose change is already there (an identical fix) is dropped as empty.
- **Release commits:** release-please's own `chore: release X.Y.Z` commits on main, if any, are never picked.
- **Temporal guards:** remove a `patched()` guard only after the release from `stable` that added it has shipped.

When a feature you want depends on one that isn't ready, either revert the unready one on main (`revert: ...`) and promote the revert with it, or merge unfinished work behind a setting that keeps it off.

## One-time setup

1. Create a GitHub App for releases (or reuse a maintainers' App) with **Contents: read and write** and **Pull requests: read and write**, and install it on this repository. It must be an App: a PR opened with the workflow's own token does not start `ci.yml`, so neither a promotion PR nor a release PR could pass `gate / ci-passed`.
2. In the repository settings, add the variable `RELEASE_APP_ID` (the App's id) and the secret `RELEASE_APP_PRIVATE_KEY` (its private key). Until `RELEASE_APP_ID` is set, the release workflow skips itself.
3. Create `stable` from the last release tag: `git push origin vX.Y.Z:refs/heads/stable`. A push runs the release workflow from the pushed branch's own copy, so make the first promotion the PR that moved releases to `stable` (or a promotion that includes it). Until then a merge into `stable` starts no release PR.
4. In **Settings → General → Pull Requests**, allow **Rebase merging** (promotion PRs need it) as well as squash merging.
5. After the first release, open each of the four packages under the repository's **Packages** and set its visibility to public, so people can pull without signing in.
6. Branch and tag rules: `gate / ci-passed` is required on `main`, `stable` and `release/*`; `stable` and `release/*` cannot be deleted or force-pushed and take changes only through a PR; `v*` tags cannot be moved or deleted.

## Cut a release

1. Merge work to `main` as usual, with Conventional Commit PR titles.
2. Decide what ships. Under **Actions**, run **promote chosen PRs** with the PR numbers (`629, 631`) or `all`, or **promote up to a commit** with a main commit sha (the last commit of a merged PR's own branch also works: the run uses the commit that PR became on main).
3. The run opens a PR `chore: promote ... to stable` that lists what went in and what stays on main. If the run fails, its log says which rule stopped it and which commits to add.
4. Wait for `gate / ci-passed`, then merge it with **Rebase and merge**. Never squash a promotion PR: the changelog is built from each commit's own title.
5. release-please opens or updates `chore: release X.Y.Z` on `stable`. Read the version and the changelog. Edit the changelog text in the PR if you want; don't change the version by hand (use `Release-As:` instead).
6. Wait for `gate / ci-passed`, then squash-merge the release PR.
7. Check the `release` workflow run: `release / version`, one `release / image` job per image, then `release / notes`. The GitHub Release lists the image references.

## Fix a released version

Fix forward on `main` first; a release only gets fixes that are already on `main`.

- **The newest line:** land the fix on `main` as a `fix:` PR, then run **promote chosen PRs** with just that PR. Release as above.
- **An older line**, once a newer minor has shipped:
  1. If the line has no branch yet, create it from its tag: `git push origin vX.Y.0:refs/heads/release/X.Y`.
  2. Cherry-pick (`-x`) the fix onto a branch from `release/X.Y` and open a PR into `release/X.Y` with the same `fix:` title.
  3. After it merges, release-please opens `chore: release X.Y.Z+1` against `release/X.Y`. Merge it to tag and publish. `latest` moves only if this is the newest version overall.

A fix release on an older line MUST NOT add a database migration (migration files are ordered, and the next minor would carry a different one with the same number). If a fix needs a migration, ship it in the next minor release instead.

## Install or upgrade a release

1. Pick a version from the [releases page](https://github.com/haicanhdieu/agent-desk/releases). For source, `git clone --branch vX.Y.Z https://github.com/haicanhdieu/agent-desk.git`, or `--branch stable` for the latest promoted code.
2. Use the four images at the same version, and set `RUNNER_IMAGE` to the runner image of that version. Pin `X.Y.Z` for a fixed version, or `X.Y` to pick up fix releases of that line.
3. Before starting the new `api` and `worker`, run the migration from the new `api` image (`node --import tsx src/migrate.ts`, [platform-setup.md](platform-setup.md)). Migrations are forward-only, so you can skip versions when upgrading, but you cannot go back to an older version after migrating.
4. Runs in progress survive a worker upgrade: workflow changes are guarded with Temporal `patched()`. A guard is removed only after the release that added it has shipped, so upgrade one minor version at a time if you need in-flight runs to finish.

## Troubleshooting

| Symptom                                                 | Fix                                                                                                                        |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `publish-main / images` failed                          | [Re-run the failed publish](#re-run-a-failed-publish).                                                                     |
| A promote run says a migration must come too            | Add the named PRs to the list, or promote up to the latest of them.                                                        |
| A promote run says a PR conflicts on stable             | It builds on an earlier PR that isn't on `stable`. Add the PRs the log names, or wait for them.                            |
| A promote run says a commit's gate is not `success`     | That commit's CI on main failed, was cancelled or still runs. Wait, or re-run its failed jobs; a pass publishes images.    |
| `test / coverage` fails on a promotion PR's guard       | A promoted commit carried a coverage exception. Add a `## Coverage exceptions` section naming the original PR, then rerun. |
| No release PR appears on `stable`                       | Only `feat`, `fix`, `perf` and breaking changes start one. Check that `RELEASE_APP_ID` is set.                             |
| The release PR lists one entry for many changes         | The promotion PR was squash-merged. Use **Rebase and merge** for promotion PRs.                                            |
| The release PR has no CI checks                         | It was opened with the wrong token. Check the App is installed on the repo with the permissions above.                     |
| `release / version` fails with a 401 or 404 for the App | The private key or App id is wrong, or the App isn't installed on this repository.                                         |
| An image push fails with `denied`                       | The package exists but is not linked to this repo: in its package settings, give this repository write access.             |
| `docker pull` asks for credentials                      | The package is still private: set it to public (setup step 5).                                                             |
