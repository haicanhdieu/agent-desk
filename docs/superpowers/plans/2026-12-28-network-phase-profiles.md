<!-- dev-plan: kind=plan id=network-phase-profiles rev=1 hash=ac2e7a031a1d spec=docs/superpowers/specs/2026-12-28-network-phase-profiles-design.md spec-hash=672cba92f1db -->
# Network Access Profiles per Phase Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each runner gets two network profiles, Setup and Agent run, so a setup script can reach more than the agent, and Blocked sites names the phase that blocked a site.

**Architecture:** A new table holds one row per runner and profile; one reader in `packages/core` serves the API and the worker and falls back to the old columns only for a runner with no row. The one gateway process of a locked pod opens one socket per locked profile, each on its own volume, and each container mounts only its own, so nothing switches in a live pod. The gateway stamps each blocked line with the profile of the socket it came in on.

**Tech Stack:** Zod 4 contracts, Drizzle and Postgres RLS, NestJS, Temporal activities, `@kubernetes/client-node`, Node `http`, bash image gate, React with TanStack Router and Query, MSW, Storybook, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-28-network-phase-profiles-design.md`. Read it with this plan. Rules (BR-n), work items (WI-n), e2e cases (TC-n.m), the Copy table and the Testing table are used from it by id and not repeated here. "#697" is `docs/superpowers/specs/2026-12-27-run-network-access-design.md`; it has its own BR and TC numbers.

## Global Constraints

- No new dependency, library, service, image, setting, flag, env var of the product, secret, permission or role.
- No workflow code changes and no `patched()`.
- Profiles are `setup` and `agent`, in that order. People see "Setup" and "Agent run". The database column is `profile_code`; every other place says "profile".
- Any pair of levels may be saved. Limits and grammar stay those of #697, per profile: 500 rules, 1,000 characters a line.
- A None or Limited container never starts open. Any failure ends the start with `the network limit could not be set up`.
- A pod whose containers are all Full is today's pod, byte for byte.
- The policy stays one key of the Job Secret, `network-policy`. Rules reach the pod only as a mounted file, never in a command, an env value or the Job spec.
- `images/runner` does not change: the shared folder stays at `/run/agentdesk-gateway` inside each container.
- The primary key of `run_blocked_sites` stays (`run_id`, `host`), and `runs.blocked_site_count` counts sites, not phases.
- The three network columns of `runners` stay and are never updated again.
- Lists of profiles come from `NetworkProfile.options`, never a typed-out pair. Only three places name a profile: the reader's fixed list for the old columns, the setup test (`setup`) and the deprecated `networkAccess` (`agent`).
- Provider-neutral names. Tenant from the session; every query through `withOrg` plus `project_id`. Never mock the access check, and never weaken, skip or delete an access test.
- Rules, hosts and log lines are untrusted text: never put them into shell, a k8s spec or SQL, and never quote a rule in an error.
- Copy comes word for word from the spec's Copy table. Design tokens only. No `any`, no unexplained `!` or cast.
- Never edit an applied migration. Never read or cite `design/archived-prototype/`. Never edit `AGENTS.md` or `.agent/`.
- Never lower a coverage threshold or the baseline.
- After Task 2 and Task 6, packages that still use the old names do not typecheck until their own task lands. That is expected. A builder reports it and does not fix a file of another task. After Task 17 `pnpm typecheck` is clean everywhere.
- **Tests by case only; paste this into every subagent prompt:** never run a whole suite, package, folder or file. `pnpm --filter <pkg> exec vitest run <file> -t "<case>"`, `pnpm --filter @agentdesk/web exec playwright test <spec> -g "<case>"`, and for `scripts/`: `pnpm exec vitest run --root scripts <file> -t "<case>"`.
- Before each commit: `devbox run fix` until `fix: clean.`. Conventional Commits with the package as scope. PR label `review:sensitive` and a high-effort security review.
- One PR for everything, docs included, even over about 5,000 lines (the human's decision: "1 pr for all").

### Permissions and tenant data

No permission, role or grant changes. All levels are project.

| Surface | Permission | Tenant data |
| --- | --- | --- |
| `PUT /api/runners/:runnerId/network-profiles/:profile` (new) | `setup:update` any | one profile of the runner, one audit row |
| `PUT /api/runners/:runnerId/network-access` (removed) | none: 404 | none |
| `runners.list`, `runners.get` | `setup:read` any | both profiles |
| `GET /api/runs/:runId/blocked-sites` | `run:read` | the run's blocked sites and their phase |
| Audit lists, project and org | unchanged | the entry's profile |
| Run start, setup test start, gateway log follower | worker, `withOrg` + `project_id` from the run or setup test row | both profiles, blocked sites |
| Network access tab / Blocked sites | `setup:read` (edit: `setup:update`) / `run:read` | as above |

### Shared names

Tasks are built in parallel against these. They are fixed.

| Name | Value |
| --- | --- |
| Policy file | `{ version: 2, profiles: { <profile>: { rules, always } } }`, only the locked profiles in use |
| Volume per locked profile | `gateway-shared-<profile>` (emptyDir) |
| Mount in the gateway | `/run/agentdesk-gateway/<profile>`, read-write. `GATEWAY_SHARED_DIR` stays `/run/agentdesk-gateway`, now the parent |
| Mount in `setup` or `agent` | its own profile's volume at `/run/agentdesk-gateway`, read-only |
| Files in each profile's folder | `proxy.sock`, `ca.crt`, `ca-bundle.crt` |
| Blocked line | `{"blocked":{"host":"<host>","kind":"site"\|"path","profile":"<profile>"}}` |
| Column `profile_kinds` | `{"setup":"site","agent":"path"}` |
| Audit payload key | `networkProfile`, on action `project.runner_network.updated` |

## Review Focus

- Someone opens the tab with `?profile=junk`, or with a name from a later release: they see Setup, not an error page. Test in Task 18.
- A save is refused on Setup and the person then picks Agent run: Agent run shows no error and no text of Setup's draft. Test in Task 18.
- The gateway restarts in a pod with two locked profiles and finds both old sockets: both are served again with the same CA. Test in Task 5.
- A phase is first refused some paths of a site, later the whole site: that phase's mark widens to the whole site and never narrows back. Test in Task 9.
- An admin duplicates a runner from before the release, which has no rows: the copy gets both rows with the source's old values, not None and not the new-runner default. Test in Task 13.

## Needs approval

None.

## Agent calls made in this plan

- Agent call: new e2e titles start with `#733` (for example `#733 BR-1: TC-1.1: …`). Reason: #697 cases in the same spec files use the same TC numbers for other rules.
- Agent call: a #697 case that already proves a #733 case is extended and carries both ids. Reason: writing it twice proves nothing more.
- Agent call: the reader loads every profile row of a runner and drops unknown codes in memory. Reason: "has one row" must also be true when the row found is not a profile that was asked for; otherwise the stale columns answer.
- Agent call: an unchanged first save still writes the rows, with no audit entry. Reason: it moves the runner off the old columns and changes no value.
- Agent call: Duplicate copies the old columns as today, besides writing the rows. Reason: smallest change; nothing reads them once rows exist.
- Agent call: the Secret size is the byte length of its values against 1,048,576, checked only for a locked start. Reason: that is what Kubernetes counts, and a Full start must not change.
- Agent call: the fake pod gets setup's route in one env value, `FAKE_SETUP_ROUTE`. Reason: the pod's own env stays the agent container's, which other specs read.
- Agent call: a local setup test makes its calls through the `broker-calls` file while `--fake-setup-hold` holds it (spec Q2). Reason: this is how the #697 cases do it.
- Agent call: a failing setup is `--fake-setup-fail` in the script, with `--fake-setup-hold` when a call must come first (spec Q4). Reason: the fake already supports both.
- Agent call: TC-13.3 queues a call to `plugins.e2e.test` as the plugin's own (spec Q3). Reason: the fake installs nothing.
- Agent call: BR-10 is proved locally with the agent's calls only (spec Q1). Reason: the fake has no terminal or plugin traffic; the image check covers the terminal.

## Spec gaps

Files the work needs that the spec's folder tree does not list. Each has one owner task. They are not in that task's **Files:**, except Task 1's, which are the printed list. The builder reports `NEEDS_FILES: <path>` and gets the file added to its ownership.

| File | Why | Task |
| --- | --- | --- |
| `apps/web/src/components/{RunBlockedSites,RunnerNetworkFields}.module.css`, `apps/web/src/features/runs/{applyEvents,map,pending,queries,transcript,useRunEvents}.ts`, `apps/web/src/mocks/{index,transcript}.ts`, `apps/web/src/screens/{DeskRunners.module.css,DeskRunners.tsx,RunDetail.tsx,RunSidePanel.tsx}` | printed by `next-stories.mjs files` | 1 |
| `apps/web/src/features/runs/detail.map.test.ts` | asserts `toBlockedSiteViews` | 15 |
| `apps/web/src/features/audit/{map.test.ts,map.changes.test.ts}` | typed `AuditEntryDto` fixtures | 15 |
| `apps/web/src/mocks/dto/audit.ts`, `apps/web/src/mocks/msw/projectSpaceScenarios.ts` | typed `AuditEntryDto` fixtures | 16 |
| `apps/web/src/features/setup-script/map.test.ts` | typed `RunnerDto` fixture | 16 |
| `apps/web/src/features/runs/{detail.route.test.tsx,queries.test.ts,realtime.test.tsx}` | typed blocked site answers | 16 |
| `apps/web/src/features/runners/{mutations.test.ts,runners.route.test.tsx}` | assert the old route and toast | 17 |

---

<!-- dev-plan:graph:begin -->
## Task graph

Generated by `dev-plan.mjs graph --write` from each task's **Depends on:** line. Do not edit it by hand.
Tasks in the same wave touch no common file and can be built in parallel; a task starts when everything it depends on is merged.

| Wave | Task | Depends on |
| ---- | ---- | ---------- |
| 1 | Task 1: Promote next stories | none |
| 1 | Task 2: Contracts: profile enum, DTOs, route and access | none |
| 1 | Task 3: Table, column and migrations | none |
| 2 | Task 4: Gateway policy version 2 and the blocked report | Task 2 |
| 2 | Task 7: Job spec: lock per container | Task 2 |
| 2 | Task 12: API: the audit entry names the profile | Task 2 |
| 2 | Task 14: API: blocked sites with their phases | Task 2, Task 3 |
| 2 | Task 15: Web: one entry per profile, its texts, and the audit wording | Task 1, Task 2 |
| 2 | Task 16: Web mocks per profile | Task 2 |
| 3 | Task 5: One gateway process, one socket per profile | Task 4 |
| 3 | Task 6: The profile reader and the policy builder | Task 2, Task 3, Task 4 |
| 3 | Task 8: Fake cluster with a route per phase | Task 4, Task 7 |
| 3 | Task 9: Worker: blocked sites per profile | Task 2, Task 3, Task 4 |
| 3 | Task 17: Web: the tab reads and saves one profile | Task 1, Task 15, Task 16 |
| 3 | Task 19: Mock e2e: the run page and the audit page | Task 15, Task 16 |
| 4 | Task 10: Worker: a run starts with both profiles | Task 6, Task 7, Task 8, Task 9 |
| 4 | Task 11: Worker: a setup test follows Setup | Task 6, Task 7, Task 8, Task 9 |
| 4 | Task 13: API: save, create, duplicate and read profiles | Task 2, Task 3, Task 6, Task 12 |
| 4 | Task 18: Mock e2e: the Network access tab | Task 17 |
| 4 | Task 20: Built-image check with mixed pods | Task 5, Task 6, Task 7 |
| 5 | Task 21: Local e2e: helpers, settings, audit and access | Task 8, Task 10, Task 11, Task 13, Task 14, Task 17 |
| 5 | Task 23: ADRs, security rules and runbooks | Task 10, Task 11, Task 13, Task 14, Task 20 |
| 6 | Task 22: Local e2e: phases, setup tests and continued runs | Task 21 |
| 7 | Task 24: Bring the #697 spec up to date | Task 13, Task 17, Task 22 |

```mermaid
graph LR
  T1["1: Promote next stories"]
  T2["2: Contracts: profile enum, DTOs, route and access"]
  T3["3: Table, column and migrations"]
  T4["4: Gateway policy version 2 and the blocked report"]
  T5["5: One gateway process, one socket per profile"]
  T6["6: The profile reader and the policy builder"]
  T7["7: Job spec: lock per container"]
  T8["8: Fake cluster with a route per phase"]
  T9["9: Worker: blocked sites per profile"]
  T10["10: Worker: a run starts with both profiles"]
  T11["11: Worker: a setup test follows Setup"]
  T12["12: API: the audit entry names the profile"]
  T13["13: API: save, create, duplicate and read profiles"]
  T14["14: API: blocked sites with their phases"]
  T15["15: Web: one entry per profile, its texts, and the audit wording"]
  T16["16: Web mocks per profile"]
  T17["17: Web: the tab reads and saves one profile"]
  T18["18: Mock e2e: the Network access tab"]
  T19["19: Mock e2e: the run page and the audit page"]
  T20["20: Built-image check with mixed pods"]
  T21["21: Local e2e: helpers, settings, audit and access"]
  T22["22: Local e2e: phases, setup tests and continued runs"]
  T23["23: ADRs, security rules and runbooks"]
  T24["24: Bring the #697 spec up to date"]
  T2 --> T4
  T4 --> T5
  T2 --> T6
  T3 --> T6
  T4 --> T6
  T2 --> T7
  T4 --> T8
  T7 --> T8
  T2 --> T9
  T3 --> T9
  T4 --> T9
  T6 --> T10
  T7 --> T10
  T8 --> T10
  T9 --> T10
  T6 --> T11
  T7 --> T11
  T8 --> T11
  T9 --> T11
  T2 --> T12
  T2 --> T13
  T3 --> T13
  T6 --> T13
  T12 --> T13
  T2 --> T14
  T3 --> T14
  T1 --> T15
  T2 --> T15
  T2 --> T16
  T1 --> T17
  T15 --> T17
  T16 --> T17
  T17 --> T18
  T15 --> T19
  T16 --> T19
  T5 --> T20
  T6 --> T20
  T7 --> T20
  T8 --> T21
  T10 --> T21
  T11 --> T21
  T13 --> T21
  T14 --> T21
  T17 --> T21
  T21 --> T22
  T10 --> T23
  T11 --> T23
  T13 --> T23
  T14 --> T23
  T20 --> T23
  T13 --> T24
  T17 --> T24
  T22 --> T24
```
<!-- dev-plan:graph:end -->

### Task 1: Promote next stories

**Depends on:** none

**Files:**

- Modify: `apps/web/src/components/AuditRow.stories.tsx`
- Modify: `apps/web/src/components/RunBlockedSites.module.css`
- Modify: `apps/web/src/components/RunBlockedSites.stories.tsx`
- Modify: `apps/web/src/components/RunBlockedSites.tsx`
- Modify: `apps/web/src/components/RunnerNetworkFields.module.css`
- Modify: `apps/web/src/components/RunnerNetworkFields.stories.tsx`
- Modify: `apps/web/src/components/RunnerNetworkFields.tsx`
- Modify: `apps/web/src/components/index.ts`
- Create: `apps/web/src/components/networkProfiles.ts`
- Modify: `apps/web/src/features/runs/applyEvents.ts`
- Modify: `apps/web/src/features/runs/detail.map.ts`
- Modify: `apps/web/src/features/runs/map.ts`
- Modify: `apps/web/src/features/runs/pending.ts`
- Modify: `apps/web/src/features/runs/queries.ts`
- Modify: `apps/web/src/features/runs/transcript.ts`
- Modify: `apps/web/src/features/runs/useRunEvents.ts`
- Modify: `apps/web/src/mocks/index.ts`
- Modify: `apps/web/src/mocks/runDetail.tsx`
- Modify: `apps/web/src/mocks/runners.ts`
- Modify: `apps/web/src/mocks/transcript.ts`
- Modify: `apps/web/src/screens/DeskRunnerNetwork.tsx`
- Modify: `apps/web/src/screens/DeskRunners.module.css`
- Modify: `apps/web/src/screens/DeskRunners.tsx`
- Modify: `apps/web/src/screens/RunDetail.tsx`
- Modify: `apps/web/src/screens/RunSidePanel.tsx`
- Modify: `apps/web/src/screens/desk.stories.tsx`
- Modify: `apps/web/src/screens/runDetail.stories.tsx`
- Modify: `apps/web/src/screens/storyIds.ts`
- Delete: `apps/web/design/next-stories/network-phase-profiles/`

The list is the output of `next-stories.mjs files network-phase-profiles`.

**This is a blocker from the spec ("Blocker: stories first"), not an ordering preference.** Every task that implements or wires this UI (15, 17) depends on it. No later task writes these stories again.

**Interfaces:**

- Consumes: nothing.
- Produces:
  - `DeskRunnerNetworkProps` gains `profile: NetworkProfile` and `onProfileChange?(profile: NetworkProfile): void`. The "Profile" `CardSelect` sits outside the part keyed by profile.
  - `RunnerNetworkFields` gains `profile: NetworkProfile`.
  - `BlockedSiteView { host: string; kind: 'host' | 'path'; profiles?: { profile: NetworkProfile; kind: 'host' | 'path' }[] }`.
  - `components/networkProfiles.ts`: `NetworkProfile`, `NETWORK_PROFILES`, `NETWORK_PROFILE_LABELS`. Task 15 changes what stands behind these names.
  - Fixtures in `@/mocks`: `networkDrafts.agent`, `runnerAuditRows.networkChanged`, `runnerAuditRows.networkChangedBeforeProfiles`, `blockedSites` with phases.

- [x] **Step 1:** Run `node .agent/skills/dev-plan/scripts/next-stories.mjs promote network-phase-profiles`. Never copy or retype a next file.
- [x] **Step 2:** If it prints `CONFLICT=` lines, resolve the markers in those files only, then run the same command with `promote network-phase-profiles --finish`.
- [x] **Step 3:** `git status --short` lists only the files above. Some `features/runs` files may come back unchanged; that is fine.
- [x] **Step 4:** Run the cases the promoted components touch: `pnpm --filter @agentdesk/web exec vitest run src/screens/runDetail.test.tsx -t "the side panel has"`, and in `src/components/RunnerNetworkFields.test.tsx` and `src/components/RunBlockedSites.test.tsx` one existing render case each by name. A case that fails only because it asserts a text the Copy table replaces is listed in the commit body; Task 15 rewrites it. Any other failure is fixed here.
- [x] **Step 5:** Open the promoted stories in Storybook: every one renders and no `Next/` title is left.
- [x] **Step 6:** Commit `feat(web): promote the network profile stories`.

### Task 2: Contracts: profile enum, DTOs, route and access

**Depends on:** none

**Files:**

- Modify: `packages/contracts/src/schemas/network-access.ts`
- Modify: `packages/contracts/src/schemas/runners.ts`
- Modify: `packages/contracts/src/schemas/audit.ts`
- Modify: `packages/contracts/src/routes.ts`
- Modify: `packages/contracts/src/route-access.ts`
- Test: `packages/contracts/src/schemas/network-access.test.ts`
- Test: `packages/contracts/src/schemas/runners.test.ts`
- Test: `packages/contracts/src/schemas/audit.test.ts`
- Test: `packages/contracts/src/routes.test.ts`
- Test: `packages/contracts/src/route-access.test.ts`
- Test: `packages/contracts/src/role-matrix.test.ts`

Delivers WI-1.

**Interfaces:**

- Consumes: the existing `RunnerNetworkAccess`, `PutRunnerNetworkAccessRequest` (unchanged), `BlockedSite`.
- Produces, all exported through the existing `export *`:

```ts
export const NetworkProfile = z.enum(['setup', 'agent']);
export type NetworkProfile = z.infer<typeof NetworkProfile>;
/** One full setting per profile, every key required. */
export const RunnerNetworkProfiles = z.record(NetworkProfile, RunnerNetworkAccess);
export type RunnerNetworkProfiles = z.infer<typeof RunnerNetworkProfiles>;
export const BlockedSiteProfile = z.object({ profile: NetworkProfile, kind: z.enum(['site', 'path']) });
// BlockedSite gains: profiles: z.array(BlockedSiteProfile), [] for sites stored before this change
/** The known profiles of a stored `profile_kinds`, in enum order. Unknown keys and values are skipped, never an error. */
export function blockedSiteProfiles(stored: unknown): z.infer<typeof BlockedSiteProfile>[];
// RunnerDto gains: networkProfiles: RunnerNetworkProfiles; networkAccess stays with a @deprecated comment
// AuditEntryDto gains: networkProfile: NetworkProfile.nullable()
// routes: runners.networkProfile = PUT /api/runners/:runnerId/network-profiles/:profile, params profile: NetworkProfile,
//         body PutRunnerNetworkAccessRequest, response RunnerDto. runners.networkAccess is removed.
// route access: 'runners.networkProfile': project('setup:update', 'runnerId')
```

- [x] **Step 1: Write the failing tests.** Compare keys with `NetworkProfile.options`, never a typed-out pair.
  - `network-access.test.ts`
    - "every profile is a valid container name": each value matches `/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/`, has at most 32 characters, and `gateway-shared-<value>` has at most 63.
    - "BlockedSite.profiles takes its names from NetworkProfile": each option parses; `post-run` is refused.
    - "blockedSiteProfiles skips what it does not know": `{agent:'path','post-run':'site',setup:'site'}` gives `[{profile:'setup',kind:'site'},{profile:'agent',kind:'path'}]`; `{}`, `null`, `[]` and `{setup:'x'}` give `[]`.
  - `runners.test.ts` "networkProfiles needs every profile": keys of a parsed DTO equal `NetworkProfile.options`; a DTO without one of them is refused; `networkAccess` is still required.
  - `audit.test.ts` "networkProfile is a profile or null": each option and `null` parse; `Setup` is refused.
  - `routes.test.ts` "a runner network profile is saved by name": method, path and params as above; each option is accepted, `post-run` and an empty text are refused; `routes.runners` has no `networkAccess`.
  - `route-access.test.ts` and `role-matrix.test.ts`: the existing `runners.networkAccess` entries become `runners.networkProfile` with the same permission and the same `ADMINS` row.
- [x] **Step 2:** Run each by case, for example `pnpm --filter @agentdesk/contracts exec vitest run src/schemas/network-access.test.ts -t "every profile is a valid container name"`. Expected: FAIL, `NetworkProfile` is not exported.
- [x] **Step 3: Implement** the block above. `RunnerDto.networkAccess` carries `@deprecated The agent profile, for Runners pages opened before profiles. It goes with the old columns.`
- [x] **Step 4:** Run the same cases. Expected: PASS.
- [x] **Step 5:** Commit `feat(contracts): add network profiles per phase`.

### Task 3: Table, column and migrations

**Depends on:** none

**Files:**

- Modify: `packages/db/src/schema/app.ts`
- Create: `packages/db/migrations/0104_runner_network_profiles.sql`
- Create: `packages/db/migrations/0105_run_blocked_sites_profiles.sql`
- Modify: `packages/db/migrations/meta/`
- Test: `packages/db/test/migrate.int.test.ts`
- Test: `packages/db/test/rls.int.test.ts`
- Test: `packages/db/test/tenant-isolation-catalog.int.test.ts`
- Test: `packages/db/test/run-blocked-sites-schema.test.ts`
- Test: `packages/db/test/applied-migrations.sha256`

Delivers WI-2. Check first that 0104 and 0105 are still free on `main`; if not, take the next two and change the names everywhere in this task.

**Interfaces:**

- Consumes: `orgPolicy()`, the shape of `runBlockedSites` (migration 0103).
- Produces, from `@agentdesk/db`:
  - `runnerNetworkProfiles` with `orgId`, `projectId`, `runnerId`, `profileCode`, `level`, `allowedRules`, `allowPackageManagers`, `updatedAt`. Columns, defaults, checks, index and key exactly as the spec's Data model table; `level` has no default.
  - `runBlockedSites.profileKinds`: jsonb, not null, default `{}`, typed `unknown` (readers parse it).

- [x] **Step 1: Write the failing tests** in `migrate.int.test.ts`, describe "migrations 0104 and 0105", with the existing `startPgAt('0103_run_blocked_sites')`, `migrateRest()` and `asOrg` pattern and two orgs:
  - "starts empty": existing runners get no row.
  - "takes only the listed codes": `setup` and `agent` insert; `post-run`, `Setup` and `''` fail with `runner_network_profiles_profile_code_check`.
  - "checks the level and wants one": `open` fails; an insert without `level` fails.
  - "keeps one row per runner and profile": a second `setup` fails with `runner_network_profiles_pkey`.
  - "goes with its runner": deleting the runner deletes its rows.
  - "is held by RLS and granted to the app": org B sees no row of org A and cannot insert one for it; `relforcerowsecurity` is true; `agentdesk_app` has SELECT, INSERT, UPDATE, DELETE.
  - "gives old blocked sites an empty profile_kinds, and an old worker's upsert still works": a row written before the migration reads `{}`; the 0103-era `insert … on conflict (run_id, host)` without the new column succeeds.
  - Add the table to the tenant table lists in `migrate.int.test.ts`, `tenant-isolation-catalog.int.test.ts` and the two-org leak case of `rls.int.test.ts`; `run-blocked-sites-schema.test.ts` expects `profile_kinds`.
- [x] **Step 2:** Run `pnpm --filter @agentdesk/db exec vitest run test/migrate.int.test.ts -t "takes only the listed codes"`, then the others by name. Expected: FAIL, relation does not exist.
- [x] **Step 3: Implement.** Change `app.ts`, run `pnpm --filter @agentdesk/db db:generate` once per migration, name the files as above, then add by hand to 0104 `FORCE ROW LEVEL SECURITY` and the grants, as 0103 does. No backfill. Add one `sha  file` line per migration to `applied-migrations.sha256`.
- [x] **Step 4:** Run the same cases. Expected: PASS.
- [x] **Step 5:** Commit `feat(db): store network profiles per runner and per blocked site`.

### Task 4: Gateway policy version 2 and the blocked report

**Depends on:** Task 2

**Files:**

- Modify: `packages/core/src/gateway/policy.ts`
- Modify: `packages/core/src/gateway/blocked-log.ts`
- Modify: `packages/core/src/gateway/server.ts`
- Modify: `packages/core/src/gateway/index.ts`
- Test: `packages/core/test/gateway/policy.test.ts`
- Test: `packages/core/test/gateway/server.test.ts`
- Test: `packages/core/test/gateway/main.test.ts`

First half of WI-4: the formats that Tasks 5 to 9 share.

**Interfaces:**

- Consumes: `NetworkProfile` (Task 2).
- Produces, exported from `packages/core/src/gateway/index.ts` and through core's own entry where its neighbours are:

```ts
export interface ProfilePolicy { rules: readonly string[]; always: readonly AlwaysReachable[] }
export interface NetworkPolicy { version: 2; profiles: Partial<Record<NetworkProfile, ProfilePolicy>> }
export const NetworkPolicySchema: z.ZodType<NetworkPolicy>; // strict; refuses version 1, an unknown profile, and no profile at all
export function compilePolicy(policy: ProfilePolicy): CompiledPolicy;
// GatewayOptions.policy: ProfilePolicy
// GatewayOptions.onBlocked(site: { host: string; kind: 'site' | 'path' }): void

/** One refused site as the gateway logs it. An unknown profile parses as none. */
export const BlockedReport: z.ZodType<BlockedReport>;
export interface BlockedReport { host: string; kind: 'site' | 'path'; profile?: NetworkProfile }
export function createBlockedLog(
  write: (line: string) => void,
  profile: NetworkProfile,
): (site: Pick<BlockedReport, 'host' | 'kind'>) => void;
```

- [x] **Step 1: Write the failing tests.**
  - `policy.test.ts` "takes version 2 only": a policy with `setup` alone, `agent` alone and both parse; `{version:1,rules:[],always:[]}`, `{version:2,profiles:{}}` and a `post-run` key are refused.
  - `main.test.ts`, describe `createBlockedLog`: "names its profile": `createBlockedLog(write, 'setup')({host:'a.test',kind:'site'})` writes `{"blocked":{"host":"a.test","kind":"site","profile":"setup"}}`; two logs with different profiles each write the same host once. The existing 10,000 case passes a profile.
  - `main.test.ts`, describe `BlockedReport`: "reads a line with no or an unknown profile as none": no `profile`, `post-run` and `5` all give `profile` undefined; a bad `kind` fails.
  - `server.test.ts` "a request cannot name its profile": a refused request with `Host`, `X-Profile` and `X-Room` headers that say `agent` calls `onBlocked` with exactly `{host, kind}`.
- [x] **Step 2:** Run each by case with `pnpm --filter @agentdesk/core exec vitest run test/gateway/<file> -t "<case>"`. Expected: FAIL.
- [x] **Step 3: Implement** the block above. Existing policy and server fixtures lose `version`, since `compilePolicy` and `startGateway` take one profile. Nothing in the gateway uses the contracts `BlockedSite` any more.
- [x] **Step 4:** Run the same cases, and `server.test.ts -t` for the existing cases whose fixture changed. Expected: PASS. The `runGateway` cases of `main.test.ts` stay red until Task 5; say so in the commit body.
- [x] **Step 5:** Commit `feat(core): policy version 2 and blocked reports with a profile`.

### Task 5: One gateway process, one socket per profile

**Depends on:** Task 4

**Files:**

- Modify: `packages/core/src/gateway/main.ts`
- Test: `packages/core/test/gateway/main.test.ts`
- Test: `scripts/runner-context.test.ts`

Second half of WI-4.

**Interfaces:**

- Consumes: Task 4's types; `startGateway` as it is, one call per profile.
- Produces: `runGateway(env, write, start?)` and `probeGateway(env)` with unchanged signatures. For each profile in the policy file: the folder `${GATEWAY_SHARED_DIR}/<profile>` with `ca.crt`, `ca-bundle.crt`, `proxy.sock`.

- [ ] **Step 1: Write the failing tests** in `main.test.ts`:
  - "serves each profile on its own socket with its own rules": Setup allows `pkg.test`, Agent run does not. The call through `setup/proxy.sock` is answered, through `agent/proxy.sock` gets 403, and the one line written has `"profile":"agent"`.
  - "serves only the profiles in the policy": with `agent` alone there is no `setup` folder.
  - "one socket failing ends the start": `start` rejects on its second call; `runGateway` rejects and the first gateway's `close` was called.
  - "refuses a version 1 policy": rejects with exactly `the network policy cannot be read`.
  - "keeps its certificate over a restart, over both stale sockets" (Review Focus; extends the existing restart case): both sockets answer after the restart, and `ca.crt` is the same file content in both folders.
  - `probeGateway` "fails while one socket is silent": both up gives true; with `agent/proxy.sock` closed, false; with an unreadable policy file, false.
  - `runner-context.test.ts`: the built bundle starts with a version 2 policy holding `agent`; the test looks for the socket under `agent/` and expects `{"blocked":{"host":"blocked.test","kind":"site","profile":"agent"}}`.
- [ ] **Step 2:** Run by case. Expected: FAIL.
- [ ] **Step 3: Implement.** Load the CA once and share it. Create each folder with `mkdir` recursive (the mount already exists in a pod), write the CA files before the socket, `chmod 0666` each socket. `close()` closes all. The probe reads the profile names from `GATEWAY_POLICY_FILE` and passes only when every socket's `/healthz` answers 200.
- [ ] **Step 4:** Run by case; `runner-context.test.ts` with `pnpm exec vitest run --root scripts runner-context.test.ts -t "<case>"`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): serve one gateway socket per network profile`.

### Task 6: The profile reader and the policy builder

**Depends on:** Task 2, Task 3, Task 4

**Files:**

- Create: `packages/core/src/runners/network-profiles.ts`
- Modify: `packages/core/src/runners/resolve.ts`
- Modify: `packages/core/src/runners/network-policy.ts`
- Modify: `packages/core/src/runners/index.ts`
- Test: `packages/core/test/runners/network-profiles.int.test.ts`
- Test: `packages/core/test/runners/network-policy.test.ts`
- Test: `packages/core/test/runners/resolve.int.test.ts`

Delivers WI-3. Protects "Could break" rows 1 and 2.

**Interfaces:**

- Consumes: `runnerNetworkProfiles`, `runners` (Task 3); `NetworkPolicy`, `ProfilePolicy` (Task 4).
- Produces, from `@agentdesk/core`:

```ts
/** What a runner row holds of the time before profiles. */
export interface OldNetworkColumns { networkLevel: string; allowedRules: string[]; allowPackageManagers: boolean }
/** Limited, no rules, package managers on: every profile of a new runner. */
export const NEW_RUNNER_NETWORK: RunnerNetworkAccess;

/** The profiles of many runners of one project, by runner id, in one query. Call inside withOrg. */
export function readNetworkProfiles<P extends string = NetworkProfile>(
  tx: Tx,
  projectId: string,
  runners: readonly (OldNetworkColumns & { id: string })[],
  names?: readonly P[], // default NetworkProfile.options
): Promise<Map<string, Record<P, RunnerNetworkAccess>>>;
export function hasNetworkProfileRows(tx: Tx, projectId: string, runnerId: string): Promise<boolean>;
/** The rows the first save fills from the old columns: `setup` and `agent` only, whatever names are asked for. */
export function firstSaveRows<P extends string = NetworkProfile>(
  old: OldNetworkColumns,
  names?: readonly P[],
): Partial<Record<P, RunnerNetworkAccess>>;

// ResolvedRunner: networkAccess is replaced by networkProfiles: RunnerNetworkProfiles
export function networkProfilesOfRunner(runner: ResolvedRunner | null): RunnerNetworkProfiles; // null: None in both
export type ContainerProfiles = Partial<Record<'setup' | 'agent', NetworkProfile>>; // container name -> profile
/** The containers whose profile is None or Limited; null when there is none (today's Full pod). */
export function lockedContainers(pod: ContainerProfiles, profiles: RunnerNetworkProfiles): ContainerProfiles | null;
/** The policy of the profiles it is given, without the Full ones; null when none is left. */
export function networkPolicyOf(
  accesses: Partial<Record<NetworkProfile, RunnerNetworkAccess>>,
  always: readonly AlwaysReachable[],
): NetworkPolicy | null;
```

- [ ] **Step 1: Write the failing tests.**
  - `network-profiles.int.test.ts`:
    - "a runner with no row reads its columns for both": Full; Limited with rules and package managers off; None.
    - "with one row the other profile is None, whatever the columns say": columns Full, only a `setup` row, then only an `agent` row. Also asked for `['setup']` alone on a runner that has only an `agent` row: None.
    - "a later profile reads None and never the columns": names `['setup','agent','post-run']`; with two rows, and with no row and columns Full (Full, Full, None). No row is written.
    - "asks only for what it is given": `['setup']` on a runner with both rows returns the key `setup` alone.
    - "reads many runners in one query, of this project only": three runners, one of them in another project: that one falls out of the row query and its rows are not used.
    - "firstSaveRows fills setup and agent only", called with `post-run` too.
    - "the check's list is NetworkProfile.options": the quoted values in `pg_get_constraintdef` of `runner_network_profiles_profile_code_check` equal the options as sets.
  - `network-policy.test.ts`:
    - "holds exactly the locked profiles it is given": for each option, given alone, the only key of `profiles` is that option; Full ones are left out; all Full gives null.
    - "gives both profiles the same always-reachable list at different levels": Limited and None; `always` is equal, `rules` differ.
    - "a setup test's own list stays its own": no ticket path in it.
    - "lockedContainers": Limited/Full with both containers gives `{setup:'setup'}`; the same with `{agent:'agent'}` only gives null; `{setup:'setup',agent:'setup'}` at Limited keeps both.
    - The existing deleted-runner case expects None for every option.
  - `resolve.int.test.ts`: the existing expectations use `networkProfiles`; add "a picked, a default and a recorded runner carry their saved profiles".
- [ ] **Step 2:** Run by case with `pnpm --filter @agentdesk/core exec vitest run test/runners/<file> -t "<case>"`. Expected: FAIL.
- [ ] **Step 3: Implement.** The row query is `inArray(runnerId, …)` and `project_id`, with no filter on `profile_code`: any row, known or not, means the columns are stale. Parse `level` with `NetworkLevel`. `NO_NETWORK` and `alwaysReachable` stay as they are; `networkAccessOfRunner` goes.
- [ ] **Step 4:** Run the same cases. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): read a runner's network profiles in one place`.

### Task 7: Job spec: lock per container

**Depends on:** Task 2

**Files:**

- Modify: `packages/core/src/kube/job-spec.ts`
- Test: `packages/core/test/kube/job-spec.test.ts`
- Test: `packages/core/test/kube/real-gateway.test.ts`

Delivers WI-5. Protects the "Could break" rows on `limitDropped` and exit 84.

**Interfaces:**

- Consumes: `NetworkProfile` (Task 2).
- Produces:

```ts
export interface LockedPodInput {
  allowCidrs: string;
  /** Container name -> its profile, only for locked containers; at least one. Same shape as Task 6's ContainerProfiles. */
  profiles: { setup?: NetworkProfile; agent?: NetworkProfile };
}
export const GATEWAY_SHARED_DIR = '/run/agentdesk-gateway';
export const gatewaySharedVolume = (profile: NetworkProfile): string => `gateway-shared-${profile}`;
/** Kubernetes refuses a Secret whose values are together over 1,048,576 bytes. */
export function fitsSecret(data: Readonly<Record<string, string>>): boolean;
```

- [x] **Step 1: Write the failing tests** in `job-spec.test.ts`:
  - "each container mounts only its own profile's volume": both locked. `setup` has `gateway-shared-setup` at `/run/agentdesk-gateway` read-only and over the system CA file, and no volume of `agent`; `agent` the reverse; `gateway` has both, at `/run/agentdesk-gateway/<profile>`, writable. No container but `gateway` mounts `gateway-config` or `gateway-state` (BR-11).
  - "a mixed pod: <locked> locked, <other> Full", for both orders. The Full container: `RuntimeDefault` seccomp, broker proxy env, broker CA mount, no room command, no `AGENTDESK_LOCKED`, no gateway volume. The locked one: `agentdesk/room.json`, room command, no proxy key and no `AGENTDESK_BROKER_HOSTS`.
  - "a mixed pod keeps its cpu and memory limit on the pod only": `spec.resources.limits` set, none on `setup` or `agent`; `ndots:1`; the reserved env names are those of both shapes.
  - "a setup test locks both containers with setup": one `gateway-shared-setup`, mounted in both.
  - "a resume has no setup container": only the agent's volume, also when the runner has a script.
  - "no setup script: agent alone is locked, and tools are fetched before it".
  - "fetch-tools runs when the container that installs the tools is locked": Limited/Full with a script yes; Full/Limited with a script no; no script with a locked agent yes.
  - "gVisor notes are written per volume": three annotations per locked profile.
  - "all Full is today's pod": equal to the Job built without `locked`.
  - "fitsSecret counts the bytes of the values": 1,048,576 fits, one more does not, a two-byte letter counts two.
  - `real-gateway.test.ts` "a mixed pod's dropped limit is found": `keepsPodResources` is false when the answer lacks `spec.resources`, true for a mixed pod that kept it.
- [x] **Step 2:** Run by case with `pnpm --filter @agentdesk/core exec vitest run test/kube/job-spec.test.ts -t "<case>"`. Expected: FAIL.
- [x] **Step 3: Implement.** Replace the single `locked` flag inside `podJob` by a per-container question. `brokerEnvVars`, the sandbox block, volume mounts and room env are built per container; pod-level resources, `ndots` and reserved names follow "any container is locked". Existing locked fixtures pass `profiles`. The broker requirement and exit codes stay.
- [x] **Step 4:** Run the same cases plus the existing locked-pod cases by name. Expected: PASS. The `run-sandbox` coverage group (86 lines, 65 branches) must still hold.
- [x] **Step 5:** Commit `feat(core): lock each run container by its own network profile`.

### Task 8: Fake cluster with a route per phase

**Depends on:** Task 4, Task 7

**Files:**

- Modify: `packages/core/src/kube/fake-gateway.ts`
- Modify: `packages/core/src/kube/fake-pod.mjs`
- Test: `packages/core/test/kube/fake-gateway.test.ts`
- Test: `packages/core/test/kube/fake-pod.test.ts`

Delivers WI-9.

**Interfaces:**

- Consumes: `NetworkPolicySchema`, `createBlockedLog(write, profile)` (Task 4); the container and volume names of a locked Job (Task 7).
- Produces, for the worker int tests and local e2e:
  - `podEnv(jobName)` stays the agent container's env.
  - Env `FAKE_SETUP_ROUTE`: JSON of `HTTPS_PROXY`, `BROKER_CA_PATH`, `AGENTDESK_BROKER_HOSTS`, each optional; set only when the Job has a `setup` container.
  - The file `gateway-log` holds lines with a profile.

- [ ] **Step 1: Write the failing tests.**
  - `fake-gateway.test.ts`: "a pod with two profiles has a route per phase" (two ports, each enforcing its own rules, both log to `gateway-log` with their profile); "a mixed pod: the Full phase goes the direct way" in both orders; "a setup test uses Setup in both containers"; "a pod gets both gateways back after a restart, on the same ports".
  - `fake-pod.test.ts`: "prompt calls wait for the agent phase"; "a resume sends its prompt calls at once"; "a call queued while setup is held uses Setup's route, a later one the agent's"; "a named session opened in setup is closed at the switch"; "a failed setup sends no prompt call" (with `--fake-setup-fail`, the results file stays without it after the pod ended).
- [ ] **Step 2:** Run by case. Expected: FAIL.
- [ ] **Step 3: Implement.** Which container is locked, and by which profile, is read from the Job's volume mounts, not guessed. `GatewayFile` holds a port per profile; start, revive and close handle all of a pod's gateways, and one that fails to start closes the others. In `fake-pod.mjs`, one variable holds the current route: `FAKE_SETUP_ROUTE` until setup has passed, then the process env. `startBrokerCalls` still polls the file from the start, but prompt calls are added only at the switch. No sleeps: order comes from `release-setup`. The proxy URL holds the proxy key, so the fake never logs it.
- [ ] **Step 4:** Run the same cases plus the existing locked and broker-call cases by name. Expected: PASS.
- [ ] **Step 5:** Commit `test(core): give the fake pod a network route per phase`.

### Task 9: Worker: blocked sites per profile

**Depends on:** Task 2, Task 3, Task 4

**Files:**

- Modify: `apps/worker/src/activities/blocked-sites.ts`
- Modify: `apps/worker/src/activities/setup-test-events.ts`
- Test: `apps/worker/test/run.activities.int.test.ts`

Part of WI-6. Protects `runs.blocked_site_count`.

**Interfaces:**

- Consumes: `BlockedReport` (Task 4), `blockedSiteProfiles` (Task 2), `runBlockedSites.profileKinds` (Task 3).
- Produces: `BlockedSiteSink.add(sites: readonly BlockedReport[]): Promise<void>`; `followBlockedSites` with an unchanged signature; `appendBlockedSiteEvents` takes `readonly BlockedReport[]`, event payload unchanged.

- [ ] **Step 1: Write the failing tests** in describe "blocked sites of a locked pod (T-22)":
  - "setup then agent merge into one row": lines for `a.test` from `setup` (site) and `agent` (path) give one row, `kind` `site`, `profile_kinds` `{"setup":"site","agent":"path"}`, count 1. Reading the same log again changes nothing.
  - "a phase widens and never narrows" (Review Focus): `agent` path, then site, then path gives `{"agent":"site"}`.
  - "a line with no or an unknown profile stores the site without a phase": no profile and `post-run` each give `{}` and count 1; a later `agent` line adds it and the count stays 1.
  - "two followers at once lose no profile": two sinks add `setup` and `agent` for one host with `Promise.all`; both are there, count 1.
  - "a stored profile this worker does not know is kept": the row holds `post-run`; after an `agent` line both keys are there.
- [ ] **Step 2:** Run `pnpm --filter @agentdesk/worker exec vitest run test/run.activities.int.test.ts -t "<case>"`. Expected: FAIL.
- [ ] **Step 3: Implement.** Pending batch: host to `{ kind, profiles }`, where per key `site` wins over `path`. In the run sink, under the run's row lock it already takes, read the stored `profile_kinds` of the batch's hosts, merge per profile, and upsert with `stored || merged` so unknown keys stay. The conflict target stays (`run_id`, `host`); `added` still counts only inserted rows. The host check, redaction and lower-casing do not change. The profile is never read from anywhere but the line's parsed field.
- [ ] **Step 4:** Run the same cases and the existing T-22 cases by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(worker): store which phase blocked a site`.

### Task 10: Worker: a run starts with both profiles

**Depends on:** Task 6, Task 7, Task 8, Task 9

**Files:**

- Modify: `apps/worker/src/activities/run.activities.impl.ts`
- Test: `apps/worker/test/run.activities.int.test.ts`

Part of WI-6: BR-9, BR-10, BR-12, BR-14 to BR-19.

**Interfaces:**

- Consumes: `networkProfilesOfRunner`, `lockedContainers`, `networkPolicyOf`, `alwaysReachable` (Task 6); `LockedPodInput`, `fitsSecret` (Task 7).
- Produces: no new export. `UNSET_NETWORK` becomes Full for each profile.

- [ ] **Step 1: Write the failing tests.** The describe "a run takes its runner's network access" is rewritten per profile. A test helper there writes profile rows (as the owner in the org's context); the columns are set only in the fallback case.
  - "each container is held by its own profile": for the pairs Limited/Limited with different rules, Full/None, Full/Limited, None/Full, Limited/Full. Assert the Job's mounts, the profiles in the Secret's policy, and a call per phase through the fake pod.
  - "no setup script: one container under Agent run"; "a resumed run with Setup Limited and Agent run Full is a Full pod": no `gateway` container, no policy.
  - "first start, retry, resume, requeue and reopen read the saved profiles": save other values between each.
  - "a save while the pod is up changes nothing in it, also in setup".
  - "a retry leaves no policy of the failed attempt": Limited/Limited fails, then both saved Full; the key is empty. And Limited/Limited to Full/Limited: the policy holds `agent` only.
  - "a deleted runner is None in both, a project with no runner row Full in both"; "a runner from before the release uses its columns in both".
  - "a Secret that does not fit is refused, one just under the limit starts": the refusal is `the network limit could not be set up`, with no Secret, no Job and no grant.
  - "setup fails: the run ends as a setup failure and the agent makes no call".
  - "Setup is Full and the agent cannot be locked: the agent does not start and the reason is shown".
  - "a run at a mixed pair reads its ticket, clones, calls the model, pushes and opens a pull request", both orders.
- [ ] **Step 2:** Run by case. Expected: FAIL.
- [ ] **Step 3: Implement** in `createRunSecretAndJob`:
  - Pod containers: `{ setup: 'setup', agent: 'agent' }` for a fresh run with a script, else `{ agent: 'agent' }`.
  - Build the always-reachable list once. Give `networkPolicyOf` only the profiles of containers the pod has.
  - Pass `locked: { allowCidrs, profiles: lockedContainers(…) }` when it is not null; `isLocked`, `grantKept` and the emptying of a leftover policy keep reading the one key.
  - Before anything is written, next to the `keepsPodResources` question and also skipped when `grantKept`: a locked start whose merged Secret (what is there, plus what will be written) does not pass `fitsSecret` throws `networkRefused()`.
- [ ] **Step 4:** Run the same cases. Expected: PASS.
- [ ] **Step 5:** Commit `feat(worker): start runs with a network profile per phase`.

### Task 11: Worker: a setup test follows Setup

**Depends on:** Task 6, Task 7, Task 8, Task 9

**Files:**

- Modify: `apps/worker/src/activities/setup-test.activities.impl.ts`
- Test: `apps/worker/test/setup-test.activities.int.test.ts`

Rest of WI-6: BR-13, BR-16, BR-22.

**Interfaces:**

- Consumes: `readNetworkProfiles`, `lockedContainers`, `networkPolicyOf` (Task 6); `LockedPodInput`, `fitsSecret` (Task 7).
- Produces: nothing new.

- [ ] **Step 1: Write the failing tests** in "a setup test takes its runner's network access", rewritten per profile:
  - "both containers follow Setup": Setup Limited with a rule, Agent run Full. The policy holds `setup` only, both containers mount `gateway-shared-setup`, the allowed call is answered and another is refused.
  - "Setup Full with Agent run None is a Full pod".
  - "a test with no script has one container, under Setup".
  - "it takes the profile saved when it starts".
  - "its log names a blocked site without a phase": the event payload has exactly `kind`, `host`, `scope`, `text`.
  - "its always-reachable list has no ticket" (existing assertion, kept).
  - "a Secret that does not fit is refused with the same reason".
- [ ] **Step 2:** Run by case. Expected: FAIL.
- [ ] **Step 3: Implement.** Replace the direct read of the three columns by the reader. Containers: `{ setup: 'setup', agent: 'setup' }` with a script, `{ agent: 'setup' }` without. `UNSET_NETWORK` and the deleted-runner None stay for this one profile.
- [ ] **Step 4:** Run the same cases. Expected: PASS.
- [ ] **Step 5:** Commit `feat(worker): hold setup tests to the Setup profile`.

### Task 12: API: the audit entry names the profile

**Depends on:** Task 2

**Files:**

- Modify: `apps/api/src/audit/audit-changes.ts`
- Modify: `apps/api/src/audit/audit-view.ts`
- Modify: `apps/api/src/audit/audit.service.ts`
- Test: `apps/api/src/audit/audit-changes.test.ts`
- Test: `apps/api/src/audit/audit-view.test.ts`

Part of WI-7: BR-23.

**Interfaces:**

- Consumes: `NetworkProfile`, `AuditEntryDto.networkProfile` (Task 2).
- Produces: `runnerNetworkAuditEntry({ projectId, runner, profile, before, after })`, payload plus `networkProfile: NetworkProfile`; `toAuditEntry` fills `networkProfile`.

- [x] **Step 1: Write the failing tests.**
  - `audit-changes.test.ts` "the entry names the profile": for each option, payload `networkProfile` is that option; the changes are still exactly `networkLevel`, `allowedRules`, `allowPackageManagers`.
  - `audit-view.test.ts` "reads the profile of a network change only": action `project.runner_network.updated` with `setup` gives `setup`; the same action without the key, with `post-run` or with `5` gives null; any other action whose stored body holds `networkProfile: 'setup'` gives null.
- [x] **Step 2:** Run with `pnpm --filter @agentdesk/api exec vitest run src/audit/<file> -t "<case>"`. Expected: FAIL.
- [x] **Step 3: Implement.** Hide the request rows of both `PUT runners.networkAccess` and `PUT runners.networkProfile` in every list that hides the first one today, project and org. Task 13 proves the hiding through the API.
- [x] **Step 4:** Run the same cases. Expected: PASS.
- [x] **Step 5:** Commit `feat(api): name the network profile in audit entries`.

### Task 13: API: save, create, duplicate and read profiles

**Depends on:** Task 2, Task 3, Task 6, Task 12

**Files:**

- Modify: `apps/api/src/runners/runners.service.ts`
- Modify: `apps/api/src/runners/runners.controller.ts`
- Modify: `apps/api/src/runners/runner-duplicate.ts`
- Modify: `apps/api/src/projects/projects.service.ts`
- Modify: `apps/api/test/helpers/runners.ts`
- Test: `apps/api/test/runners.int.test.ts`
- Test: `apps/api/test/authz.int.test.ts`
- Test: `apps/api/test/scope.int.test.ts`

Part of WI-7: BR-3, BR-5 to BR-8, BR-23 to BR-27.

**Interfaces:**

- Consumes: Task 6's reader functions and `NEW_RUNNER_NETWORK`; Task 12's `runnerNetworkAuditEntry`; existing `lockProject`.
- Produces:
  - `RunnersService.putNetworkProfile(org, runnerId, profile: NetworkProfile, body: RunnerNetworkAccess): Promise<RunnerDto>`; `putNetworkAccess` goes.
  - Test helpers: `putRunnerNetwork(t, cookie, runnerId, body, profile?)`, where no profile saves both; `dropNetworkProfileRows(t, orgId, runnerId)`, which deletes the rows as the owner inside the org's context, for a runner with only the old columns.

- [ ] **Step 1: Write the failing tests** in `runners.int.test.ts`:
  - "saves one profile and leaves the other", for each option.
  - "a bad or over-limit body changes neither profile": 400 and no audit entry.
  - "an unknown profile name is 400", with no row and no audit entry.
  - "create, the Default runner and duplicate write one row per NetworkProfile.options": the first two with `NEW_RUNNER_NETWORK` and old level column `limited`; duplicate with both values of the source.
  - "a duplicate of a runner from before the release gets its old values in both" (Review Focus).
  - "a runner with only the old columns shows them in both".
  - "the first save writes both rows and leaves the old columns", the unsaved profile with the old values.
  - "a save never fills another missing profile from the columns": one row present, columns Full. The other stays None; saving the missing one creates its row.
  - "networkAccess equals Agent run", after a Setup save and after an Agent run save.
  - "the old route answers 404 and stores nothing".
  - "a changed save adds one entry naming the profile, an unchanged save none".
  - "the request rows of the old and the new route are hidden, project and org": the change entries show, and an old entry without a profile reads null.
  - "two admins at once": different profiles, both kept; same profile, the stored value equals the answer of the save whose audit entry is newest, and there are two entries whose old values form a chain.
  - "a list of runners loads its profiles in one query".
- [ ] **Step 2: Rewrite the access tests, never weaken them.** In `authz.int.test.ts` and `scope.int.test.ts` the `runners.networkAccess` entries become `runners.networkProfile`, run for each option: owner and admin allowed; member and viewer 403, also for an unknown runner id; admin of P1 on a runner of P2 404; org B 404; signed out 401; a role with `setup:read` alone cannot save. The same list for `runners.list` and `runners.get`, which carry the profiles.
- [ ] **Step 3:** Run by case with `pnpm --filter @agentdesk/api exec vitest run test/<file> -t "<case>"`. Expected: FAIL.
- [ ] **Step 4: Implement.** One transaction: find the runner, `lockProject`, read again, take `before` from the reader, insert `firstSaveRows` when the runner has no row, upsert the saved profile, touch `runners.updated_at`, write the audit entry only when `sameNetworkAccess` is false. Every query on the new table filters `project_id`. The DTO's `networkAccess` is `networkProfiles.agent`. The list reads all profiles with one `readNetworkProfiles` call. `runner-duplicate.ts` reads the source through the reader, in the transaction that reads the rest.
- [ ] **Step 5:** Run the same cases. Expected: PASS.
- [ ] **Step 6:** Commit `feat(api): save and read network profiles per runner`.

### Task 14: API: blocked sites with their phases

**Depends on:** Task 2, Task 3

**Files:**

- Modify: `apps/api/src/runs/runs.service.ts`
- Test: `apps/api/test/runs.int.test.ts`

Rest of WI-7: BR-20, BR-21.

**Interfaces:**

- Consumes: `blockedSiteProfiles` (Task 2), `runBlockedSites.profileKinds` (Task 3).
- Produces: `GET /api/runs/:runId/blocked-sites` items with `profiles`.

- [x] **Step 1: Write the failing tests** beside the existing blocked-site cases:
  - "names the phases of each site, in profile order": `{"agent":"path","setup":"site"}` gives `[{setup,site},{agent,path}]`, one item, `total` 1.
  - "a site from before profiles has none": `{}` gives `[]` and keeps `kind`.
  - "a stored profile it does not know is left out": `{"setup":"site","post-run":"site"}` gives `setup` alone, no error.
  - The existing role, scope and cross-org cases of this route also assert `profiles` for the allowed roles and no body data for 403 and 404.
- [x] **Step 2:** Run by case. Expected: FAIL.
- [x] **Step 3: Implement**: select `profile_kinds` and map it with `blockedSiteProfiles`. Order and paging do not change.
- [x] **Step 4:** Run the same cases. Expected: PASS.
- [x] **Step 5:** Commit `feat(api): return the phase of each blocked site`.

### Task 15: Web: one entry per profile, its texts, and the audit wording

**Depends on:** Task 1, Task 2

**Files:**

- Modify: `apps/web/src/components/networkProfiles.ts`
- Modify: `apps/web/src/components/index.ts`
- Modify: `apps/web/src/components/RunnerNetworkFields.tsx`
- Modify: `apps/web/src/components/RunBlockedSites.tsx`
- Modify: `apps/web/src/screens/DeskRunnerNetwork.tsx`
- Modify: `apps/web/src/features/runs/detail.map.ts`
- Modify: `apps/web/src/features/audit/describeAction.ts`
- Test: `apps/web/src/components/RunnerNetworkFields.test.tsx`
- Test: `apps/web/src/components/RunBlockedSites.test.tsx`
- Test: `apps/web/src/features/audit/describeAction.test.ts`

Part of WI-8. Depends on Task 1 because the spec blocks UI work on the promoted stories. What a person sees in the stories does not change.

**Interfaces:**

- Consumes: `NetworkProfile` (Task 2); the promoted components (Task 1).
- Produces, from `@/components`:

```ts
export type { NetworkProfile } from '@agentdesk/contracts';
export interface NetworkProfileTexts {
  name: string;
  description: string;
  /** When a saved change applies. */
  applies: string;
  /** Heading of the always-reachable list. */
  reach: string;
  ticket: string;
  /** Shown under the list, for a profile that setup tests use. */
  tests?: string;
}
export const NETWORK_PROFILE_TEXTS = { … } satisfies Record<NetworkProfile, NetworkProfileTexts>;
export const NETWORK_PROFILES: readonly NetworkProfile[]; // NetworkProfile.options
```

`toBlockedSiteViews` in `detail.map.ts` maps the DTO's `profiles`, `site` to `host`.

- [x] **Step 1: Write the failing tests.** Exact strings from the Copy table.
  - `RunnerNetworkFields.test.tsx`: "Setup says when a change applies, what it reaches and what tests do not get"; "Agent run says a resumed run uses only this profile and has no setup test paragraph"; "every profile has its texts": keys of `NETWORK_PROFILE_TEXTS` and `NETWORK_PROFILES` equal `NetworkProfile.options`, and a record without `agent` is pinned with `// @ts-expect-error` on `satisfies Record<NetworkProfile, NetworkProfileTexts>`.
  - `RunBlockedSites.test.tsx`: the item texts "example.com, Setup"; "example.com, Agent run (some paths)"; "example.com, Setup, Agent run (some paths)"; with the profiles given in the other order the same text; no profiles: "example.com" and "example.com, some paths".
  - `describeAction.test.ts`: for `setup` and `agent`, each with and without a runner name, the sentence of the Copy table with the profile and the runner name as bold parts. `networkProfile: null` keeps today's words, with and without a name (the existing cases at lines 95-96 and 100-101 stay).
- [x] **Step 2:** Run with `pnpm --filter @agentdesk/web exec vitest run <file> -t "<case>"`. Expected: FAIL.
- [x] **Step 3: Implement.** Move `PROFILE_DESCRIPTIONS` and `PROFILE_TEXT` into the record and delete them, the local enum and `NETWORK_PROFILE_LABELS`. The dropdown, the fields, Blocked sites and the audit wording read the record. In `describeAction.ts` add the key `PUT runners.networkProfile` beside the old one. `kind` gives the "some paths" mark only when `profiles` is empty.
- [x] **Step 4:** Update the gap files named in "Spec gaps" for this task: `detail.map.test.ts` "maps the phases of a blocked site", and `networkProfile: null` in the typed audit fixtures.
- [x] **Step 5:** Run the same cases; open the stories of the three components. Expected: PASS, and they look as approved.
- [x] **Step 6:** Commit `feat(web): keep all texts of a network profile in one entry`.

### Task 16: Web mocks per profile

**Depends on:** Task 2

**Files:**

- Modify: `apps/web/src/mocks/dto/runners.ts`
- Modify: `apps/web/src/mocks/dto/runs.ts`
- Modify: `apps/web/src/mocks/msw/db.ts`
- Modify: `apps/web/src/mocks/msw/handlers.ts`
- Test: `apps/web/src/mocks/msw/contract.test.ts`

Part of WI-8: the fixtures Tasks 17 to 19 need.

**Interfaces:**

- Consumes: Task 2's contracts.
- Produces:
  - `networkRunners` keeps `none`, `limited`, `full`, `withPaths` (the same value in both profiles; `full` is the runner from before the release) and gains `differs` (Setup Limited, `setup.example.com`, package managers on; Agent run Limited, `agent.example.com`, off), `fullNone`, `fullLimited` (Agent run Limited, `agent.example.com`, off) and `oldLimited` (both Limited, `old.example.com`, off).
  - `blockedSitesRun` gains `phases` (`setup.example.com` in setup, `agent.example.com` in agent), `both`, `marks`, `agentPaths` and `beforeProfiles`, with the sites of TC-20.1 to TC-20.4 and TC-21.1.
  - The MSW handler for `runners.networkProfile` saves one profile; `networkAccess` in answers equals `agent`; a new runner has both Limited with package managers on; duplicate copies both.

- [x] **Step 1: Write the failing tests** in `contract.test.ts`, rewriting the `runners.networkAccess` cases (3560-3605): "a save of one profile leaves the other", for each option; "a bad line is 400 and stores nothing"; "without setup:update it is 403"; "a new and a duplicated runner"; "every blocked site fixture parses", the new runs included.
- [x] **Step 2:** Run `pnpm --filter @agentdesk/web exec vitest run src/mocks/msw/contract.test.ts -t "<case>"`. Expected: FAIL.
- [x] **Step 3: Implement.** Add new fixtures as new runners and runs; do not change what existing ones mean, since other specs count and read them. If the added runners break an exact list in a named test, seed them only in the mock scenario the new cases use. Update this task's gap files (typed fixtures only).
- [x] **Step 4:** Run the same cases. Expected: PASS.
- [x] **Step 5:** Commit `test(web): mock network profiles and phases of blocked sites`.

### Task 17: Web: the tab reads and saves one profile

**Depends on:** Task 1, Task 15, Task 16

**Files:**

- Modify: `apps/web/src/app/routes/o.$org.p.$project.desk.runners.tsx`
- Modify: `apps/web/src/features/runners/map.ts`
- Modify: `apps/web/src/features/runners/mutations.ts`

Rest of WI-8: BR-1 to BR-5, BR-26, BR-28. Its tests are in two gap files, `runners.route.test.tsx` and `mutations.test.ts`.

**Interfaces:**

- Consumes: `NETWORK_PROFILE_TEXTS`, `NETWORK_PROFILES`, `DeskRunnerNetworkProps` (Tasks 1, 15); MSW (Task 16).
- Produces: search param `profile`; `toNetworkDraft(access: RunnerNetworkAccess): NetworkDraft`; `networkRequest(draft, saved: RunnerNetworkAccess)`; `useSaveRunnerNetwork` with variables `{ runnerId, profile, body }`.

- [ ] **Step 1: Write the failing tests.**
  - `mutations.test.ts`: the PUT goes to `/api/runners/<id>/network-profiles/<profile>` and refreshes `runnersKey` and the runner key.
  - `runners.route.test.tsx`: "the dropdown has one entry per profile"; "picking Agent run puts it in the URL, and Setup takes it out"; "a save sends only the shown profile", toast "Agent run network access saved"; "a refusal stays on its profile and is gone after a switch"; "opening another runner or leaving the tab drops profile"; "the dropdown is disabled while saving"; "arrow keys in the open list keep it open and focused while the form changes".
- [ ] **Step 2:** Run by case. Expected: FAIL.
- [ ] **Step 3: Implement.** `RunnersSearch` gains `profile`, an optional `NetworkProfile` that falls back to none on a bad value; the first profile is left out. The form, the save state map and the `reload` remount are keyed by runner and profile. Read `networkProfiles`, never `networkAccess`. No optimistic update.
- [ ] **Step 4:** Run the same cases, then `pnpm typecheck`. Expected: PASS and clean.
- [ ] **Step 5:** Commit `feat(web): edit a runner's network access per profile`.

### Task 18: Mock e2e: the Network access tab

**Depends on:** Task 17

**Files:**

- Modify: `apps/web/e2e/mock/runners-network.spec.ts`

Part of WI-12. Covers BR-1 (TC-1.1), BR-2 (TC-2.1, TC-2.2), BR-3 (TC-3.1), BR-4 (TC-4.1, TC-4.2), BR-5 (TC-5.1 to TC-5.6), BR-6 (TC-6.1), BR-7 (TC-7.1, TC-7.2), BR-8 (TC-8.1), BR-24 (TC-24.1, TC-24.2), BR-26 (TC-26.1), BR-28 (TC-28.1 to TC-28.4).

**Interfaces:**

- Consumes: the fixtures of Task 16, the page of Task 17.
- Produces: nothing for later tasks.

- [ ] **Step 1:** Update the shared helpers: `watchPuts` matches `/network-profiles/(setup|agent)$`; the saved toast takes the profile's name; `expectAlwaysReachable` and `APPLIES` take the profile. Add `pickProfile(page, 'Setup' | 'Agent run')` and `expectProfile(page, name, { level, rules, packages })`. #697 cases keep their ids and now run on Setup, the first profile.
- [ ] **Step 2: Write the cases** with the Given, Steps and Expected of the spec. The file's header explains that the mock store is seeded on every load, so "reload" is going to another runner and back; keep that. TC-5.1 to TC-5.6 share one table. TC-24.1, TC-24.2 and TC-7.1 extend the #697 cases TC-41.1, TC-41.2 and TC-6.1 and carry both ids.
- [ ] **Step 3: Write the two Review Focus cases:** "#733: ?profile=junk shows Setup" (also `?profile=post-run`) and "#733: a refused save is dropped when the profile changes" (refused on Setup with `https://example.com`; on Agent run no error and no Setup text; back on Setup the saved rules).
- [ ] **Step 4:** Build with `vite build --mode mock` and run `pnpm --filter @agentdesk/web exec playwright test e2e/mock/runners-network.spec.ts -g "#733"`, then the changed #697 cases by id. Expected: PASS.
- [ ] **Step 5:** Commit `test(web): mock e2e for network profiles`.

### Task 19: Mock e2e: the run page and the audit page

**Depends on:** Task 15, Task 16

**Files:**

- Modify: `apps/web/e2e/mock/run-blocked-sites.spec.ts`
- Modify: `apps/web/e2e/mock/project-audit.spec.ts`

Part of WI-12. Covers BR-19 (TC-19.1 to TC-19.3), BR-20 (TC-20.1 to TC-20.5), BR-21 (TC-21.1), BR-23 (TC-23.1).

**Interfaces:**

- Consumes: `blockedSitesRun` (Task 16), the wording of Task 15.
- Produces: nothing for later tasks.

- [ ] **Step 1:** `openStatedRun` passes sites with `profiles`; the #697 expectations of a listed site take the new text where the fixture has a phase.
- [ ] **Step 2: Write the cases.** TC-19.1, TC-19.2 and TC-19.3 extend TC-39.1, TC-39.2 and TC-39.5 of #697 and carry both ids. TC-20.5 runs once as member and once as viewer and asserts no link in the section. TC-20.4 and TC-21.1 also assert that no path text is shown.
- [ ] **Step 3:** In `project-audit.spec.ts`, TC-40.4's entry gets a profile and the new sentence. TC-23.1 has three entries (Setup, Agent run, one with `networkProfile: null`): the bold parts, and exactly three rows in each changes table.
- [ ] **Step 4:** Run both files with `-g "#733"`, then TC-40.4 and the changed #697 cases by id. Expected: PASS.
- [ ] **Step 5:** Commit `test(web): mock e2e for the phase of blocked sites and audit entries`.

### Task 20: Built-image check with mixed pods

**Depends on:** Task 5, Task 6, Task 7

**Files:**

- Modify: `scripts/broker-gate/pod.ts`
- Modify: `scripts/broker-gate/main.ts`
- Modify: `scripts/broker-gate/check.ts`
- Modify: `scripts/smoke-broker.sh`
- Test: `scripts/broker-gate-pod.test.ts`
- Test: `scripts/broker-gate-check.test.ts`

Delivers WI-10: BR-11, BR-12, BR-18, BR-19 on the real image. Protects "Could break" row 5.

**Interfaces:**

- Consumes: `buildRunJob` with `locked.profiles` (Task 7), `networkPolicyOf`, `lockedContainers` (Task 6), the gateway bundle (Task 5).
- Produces: `buildLockedCase(o: BuildCaseInput & { levels: { setup: NetworkLevel; agent: NetworkLevel } })`; `CaseMeta.locked?: readonly ('setup' | 'agent')[]`; case id `<plugin>--<case>--<setup>-<agent>`.

- [ ] **Step 1: Write the failing tests.**
  - `broker-gate-pod.test.ts`: "a pair writes one shared folder per locked profile": the parsed `policy.json` has version 2 and exactly the locked profiles; `setup-args` and `args` each name their own folder. "a Full container keeps its broker env, the locked one has no proxy key", both orders. "the escape list has the attempts on the other profile".
  - `broker-gate-check.test.ts`: "a mixed pod: only the locked container may not see the proxy key": the key in the Full container's environment list is fine, in the locked one's a problem; a hit on the blocked host is `escaped` in both. The `version: 1` of the grant in this file stays.
- [ ] **Step 2:** Run with `pnpm exec vitest run --root scripts broker-gate-pod.test.ts -t "<case>"`. Expected: FAIL.
- [ ] **Step 3: Implement.** Pairs for one code case per provider: None/None and Limited/Limited as today (the second with different rules per profile), plus Full/Limited, None/Limited and Limited/Full. In a mixed pod the escape script runs only in the locked containers and an attached terminal; the Full container never calls the blocked host.
  - New escape attempts in the agent and the attached terminal, each with an allowed call as control: no Setup socket, volume or policy file in sight; the proxy key a Full setup wrote to `/workspace` reaches the broker neither directly nor through the agent's gateway with wider access; a background process started by setup is gone and sent nothing.
  - An HTTPS call with the file at `BROKER_CA_PATH` works in each container, in both orders (Full then locked, locked then Full).
  - `check_lock_failures` gains: a Full setup with an agent that cannot be locked exits 84 and starts no agent; a gateway with one dead socket fails its probe.
  - `smoke-broker.sh`: `start_gateway` mounts one folder per locked profile below `/run/agentdesk-gateway`. `locked_pod` still takes `$shared`, now the container's own profile folder, so the argument texts asserted in `scripts/smoke-broker.test.ts` stay true and that file does not change.
- [ ] **Step 4:** Run the same cases, then `scripts/smoke-broker.test.ts -t "locked: the pod has no network"`. With a Docker engine, build the runner image and run `scripts/smoke-broker.sh` for one provider (`GATE_ONLY=<plugin>`). Expected: PASS and one `gate: ok` line per pair. Without Docker, say so in the PR; the CI job `images / build` runs it.
- [ ] **Step 5:** Commit `test(images): check mixed network profiles on the built image`.

### Task 21: Local e2e: helpers, settings, audit and access

**Depends on:** Task 8, Task 10, Task 11, Task 13, Task 14, Task 17

**Files:**

- Modify: `apps/web/e2e/local/helpers.ts`
- Modify: `apps/web/e2e/local/run-network-access.spec.ts`

Part of WI-12. Covers BR-3 (TC-3.2, TC-3.3), BR-6 (TC-6.2, TC-6.3), BR-23 (TC-23.2 to TC-23.4), BR-24 (TC-24.3 to TC-24.5), BR-25 (TC-25.1, TC-25.2), BR-27 (TC-27.1, TC-27.2). It also brings every #697 case of the file up to date, except TC-26.2, which Task 22 rewrites.

**Interfaces:**

- Consumes: the running stack with Tasks 8 to 17.
- Produces, for Task 22:
  - `helpers.ts`: `setRunnerNetworkById(api, runnerId, access, profile?)` and `setRunnerNetwork(api, projectId, access, profile?)`; no profile sets both, so other specs keep their meaning.
  - In the spec file: `setProfiles(runnerId, { setup, agent })`, `pickProfile(page, name)`, `expectBoth(page, { setup, agent })`, and `auditRows(page, runner, profile)`, `openEntry(page, who, runner, profile)`.

- [ ] **Step 1:** Change the helpers. `networkOf` reads `networkProfiles`. `auditRows` and `openEntry` find rows by the new sentence.
- [ ] **Step 2:** Update the #697 cases: listed sites now read "<host>, Agent run", or "<host>, Agent run (some paths)"; save toasts name the profile; the refused PUTs of TC-41.3, TC-41.4, TC-42.1 and TC-42.2 go to the new route for both profiles. TC-24.3, TC-24.4, TC-25.1 and TC-25.2 extend those four and carry both ids. Weaken nothing: every 403 and 404 stays, and so does the check that nothing was stored.
- [ ] **Step 3: Write the other cases** from the spec. TC-27.1 uses two browser contexts. TC-27.2 sends both PUTs with `Promise.all` and compares the stored level with the newest Setup audit entry, not with a fixed winner. TC-23.4 counts entries before and after.
- [ ] **Step 4:** With the stack up (`devbox run dev`), run `pnpm --filter @agentdesk/web exec playwright test e2e/local/run-network-access.spec.ts -g "<TC id>"` for each new and changed case (config and flags: `docs/runbooks/tests-and-e2e.md` §3a). Expected: PASS. If the stack cannot start, list the cases in the PR as written, not run.
- [ ] **Step 5:** Commit `test(web): local e2e for saving and guarding network profiles`.

### Task 22: Local e2e: phases, setup tests and continued runs

**Depends on:** Task 21

**Files:**

- Modify: `apps/web/e2e/local/run-network-access.spec.ts`

Rest of WI-12. Covers BR-9 (TC-9.1, TC-9.2), BR-10 (TC-10.1 to TC-10.3), BR-12 (TC-12.1 to TC-12.4), BR-13 (TC-13.1 to TC-13.3), BR-14 (TC-14.1, TC-14.2), BR-15 (TC-15.1 to TC-15.3), BR-16 (TC-16.1 to TC-16.3), BR-17 (TC-17.1 to TC-17.3), BR-18 (TC-18.1, TC-18.2), BR-20 (TC-20.6), BR-22 (TC-22.1, TC-22.2), and #697 TC-26.2.

**Interfaces:**

- Consumes: Task 21's helpers; existing `startOn`, `callFrom`, `startSetupTest`, `openTestLog`, `stopWaitingRun`, `resumeRun`, `expectListed`.
- Produces: `startHeldRun(profiles, { flags?, script? }): Promise<string>`: saves both profiles and a script with `--fake-setup-hold`, starts a run and waits until `${FAKE_STATE_DIR}/kube/run-<id>/setup-log` holds `agentdesk: setup begin`. `releaseSetup(runId)`: writes `release-setup` in that folder and waits for the setup result. Neither sleeps.

- [ ] **Step 1: Write the held-setup cases** (TC-9.x, 10.x, 12.x, 14.2, 15.1, 16.1, 20.6). A call queued with `callFrom` before `releaseSetup` is setup's; one after it is the agent's. TC-12.x share a table of four pairs. TC-14.2 adds `--fake-setup-fail`. TC-15.1 reads both saves back before the next call.
- [ ] **Step 2: Write TC-14.1:** the script has `--fake-setup-fail` and the prompt has `--fake-broker-calls`. Wait for the failed state, then assert from the pod's files that there is no result of the prompt call and no agent output.
- [ ] **Step 3: Write the continued runs** (TC-15.2, 15.3, 16.2, 17.x), on the seams of the #697 BR-32 and BR-38 cases. TC-17.x also assert that the new pod has no `setup begin` line. TC-17.3 uses the requeue describe's project settings.
- [ ] **Step 4: Write the setup test cases** (TC-13.x, 16.3, 22.x) with `startSetupTest`. TC-22.1 and TC-22.2 extend TC-31.1 and TC-31.2 of #697 and carry both ids. Rewrite #697 TC-26.2 as "TC-26.2: a setup test follows Setup and the agent follows Agent run": Setup allows `pkg.e2e.test`, Agent run does not; the setup test's call is answered and the run's agent is refused. Task 24 puts the same title in the #697 spec.
- [ ] **Step 5: Write TC-18.1 and TC-18.2** by giving the body of the #697 BR-20 loop a pair of levels and a setup script with no hold. Assert that no code host, ticket source or model API is listed.
- [ ] **Step 6:** Poll Blocked sites to the expected count, then compare as a set of site and phase. Run each new or changed case by id, as in Task 21. Expected: PASS, or listed as not run.
- [ ] **Step 7:** Commit `test(web): local e2e for the network of each phase`.

### Task 23: ADRs, security rules and runbooks

**Depends on:** Task 10, Task 11, Task 13, Task 14, Task 20

**Files:**

- Modify: `docs/adr/0104-access-control-rbac.md`
- Modify: `docs/adr/0107-run-sandbox-and-secrets.md`
- Modify: `docs/adr/0108-run-lifecycle.md`
- Modify: `docs/adr/0109-capacity-and-admission.md`
- Modify: `docs/adr/0110-live-view-terminal-sse-transcript.md`
- Modify: `docs/adr/0113-build-ci-and-deployment.md`
- Modify: `docs/conventions/security.md`
- Modify: `docs/runbooks/platform-setup.md`
- Modify: `docs/runbooks/network-access-cluster-check.md`

Part of WI-11. Rewrite rules in place: no amendment notes, no links to specs or plans. Check every changed claim against the code on the branch and update `Last verified`.

**Interfaces:** consumes the finished code; produces nothing for later tasks.

- [ ] **Step 1: ADR-0107.** Profiles per runner and per container; one gateway process with one socket and one volume per locked profile; the mixed pod's shapes; policy version 2; which profile a run, a continued run and a setup test use; plugins install under Agent run; the reader's fallback to the old columns. The blocked line holds host, kind and profile (today's text wrongly says "host only"). Known gaps: the Secret size refusal; separate volumes on real Kubernetes and gVisor are not proven by CI.
- [ ] **Step 2: The other ADRs.**
  - 0104: the hidden audit request rows of both routes.
  - 0108: a new pod reads the saved profiles, a pod that is there keeps its own.
  - 0109: a mixed pod has its cpu and memory limit on the pod only.
  - 0110: the phases on blocked sites; the count is per site; a phase added to a listed site shows at the next load.
  - 0113: the deploy order (migration, worker with its matching runner image, API, web); the worker must not go back; a worker and a runner image of different policy versions refuse locked pods; the two roll-over limits next to each other: a save on an old API is not applied to a runner that has rows, and a duplicate made there copies only the old columns, so the copy can be looser until someone saves it.
- [ ] **Step 3: Conventions and runbooks.** `security.md`: the run pod rules (lines 79 and 85). `platform-setup.md`: lines 15 and 77. `network-access-cluster-check.md`: set both profiles before the escape list; add checks for a pod with two locked profiles, both mixed orders with an HTTPS call in each container (Kubernetes' own subPath mount), and the same on gVisor.
- [ ] **Step 4:** Search these files for "network access", "network-access", "gateway-shared", "one setting" and "host only"; every hit is true. No doc test exists; the reviewer checks the claims.
- [ ] **Step 5:** Commit `docs: describe network profiles per phase`.

### Task 24: Bring the #697 spec up to date

**Depends on:** Task 13, Task 17, Task 22

**Files:**

- Modify: `docs/superpowers/specs/2026-12-27-run-network-access-design.md`

Rest of WI-11. It waits for Task 22 because its case titles must match the test titles.

**Interfaces:** consumes the final behaviour, copy and titles; produces nothing.

- [ ] **Step 1:** Go through the table in this spec's "The #697 spec" row by row and correct each part. Ids stay. Rewrite nothing that is still true. The business rules stand in two places; change both alike.
- [ ] **Step 2:** TC-26.2 gets the title and steps of Task 22, TC-40.1 and TC-40.4 the new audit sentence, and TC-41.3, TC-41.4, TC-42.1 and TC-42.2 the new route for both profiles.
- [ ] **Step 3:** Search the file for "setting", "same rules", "network-access", "networkAccess" and "network access on"; every hit is true now.
- [ ] **Step 4:** Run `node .agent/skills/dev-plan/scripts/dev-plan.mjs stamp docs/superpowers/specs/2026-12-27-run-network-access-design.md`, then `check` on the same file. Never edit the marker by hand. The script now calls the #697 plan `stale`; that plan is built and stays as it is.
- [ ] **Step 5:** Commit `docs: update the run network access spec for profiles`.

## Before the PR

- [ ] `pnpm typecheck` is clean, and every new or changed case has been run by name; report the real results.
- [ ] `grep -rnE "runners\.networkAccess|/network-access\b" apps packages` finds only the hidden audit action and its old wording, module imports, and the tests of both and of the old route's 404. `runners.networkLevel` is read or written only by the reader, create, the Default runner and duplicate.
- [ ] Check again against the final API shape that an open tab from before the release accepts the extra fields (`packages/contracts/src/client/api.ts:128-146` does not parse answers).
- [ ] Rebase on `main`. If #724 is merged, expect small conflicts in `route-access.ts`, `routes.ts`, `describeAction.ts` and `mocks/msw/handlers.ts`; check the migration numbers again.
- [ ] The PR body names: the human's decision for one PR over the size guide ("1 pr for all"), the deploy order and "the worker must not go back", the two accepted roll-over limits, the files of "Spec gaps", the local and image cases run and not run, and the real-cluster check that a person does.

## Coverage of the spec

| Rule | Proved by |
| --- | --- |
| BR-1, BR-2, BR-4 | Tasks 15, 17, 18 |
| BR-3 | Tasks 2, 13, 18, 21 |
| BR-5 | Tasks 2, 13, 18 |
| BR-6 | Tasks 13, 18, 21 |
| BR-7 | Tasks 6, 10, 13, 18 |
| BR-8 | Tasks 13, 18 |
| BR-9, BR-10, BR-12 | Tasks 5, 7, 10, 20, 22 |
| BR-11 | Tasks 7, 20 (not e2e) |
| BR-13 | Tasks 7, 11, 22 |
| BR-14 | Tasks 10, 22; the timeout by the existing `images/runner/test/entrypoint.test.ts` |
| BR-15, BR-16 | Tasks 10, 11, 22 |
| BR-17 | Tasks 7, 10, 22 |
| BR-18 | Tasks 10, 20, 22 |
| BR-19 | Tasks 10, 19, 20 |
| BR-20 | Tasks 3, 9, 14, 15, 19, 22 |
| BR-21 | Tasks 3, 14, 15, 19 |
| BR-22 | Tasks 11, 22 |
| BR-23 | Tasks 12, 13, 15, 19, 21 |
| BR-24 | Tasks 2, 13, 18, 21 |
| BR-25 | Tasks 13, 21 |
| BR-26 | Tasks 13, 17, 18 |
| BR-27 | Tasks 13, 21 |
| BR-28 | Tasks 15, 18 |

| Work item | Tasks |
| --- | --- |
| WI-1 | 2 |
| WI-2 | 3 |
| WI-3 | 6 |
| WI-4 | 4, 5 |
| WI-5 | 7 |
| WI-6 | 9, 10, 11 |
| WI-7 | 12, 13, 14 |
| WI-8 | 1, 15, 16, 17 |
| WI-9 | 8 |
| WI-10 | 20 |
| WI-11 | 23, 24 |
| WI-12 | 18, 19, 21, 22 |
