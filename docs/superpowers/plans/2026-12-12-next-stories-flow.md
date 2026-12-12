# Plan: retire the HTML prototype, design UI as "next stories" in Storybook

Status: approved and built (two PRs). Differences from this plan: the folder is apps/web/design/next-stories/<slug>/; `shots` was not built (the byte check, typecheck and render run prove the baseline); the story smoke test moved to a shared helper, src/test/storiesSmoke.tsx.
Checkout studied: `fix/trigger-mode-tip-tooltip` worktree (`b5521f27`). Serena was available and used for `storyIds.ts`; some `.ts` config files were read with plain tools (see report).

## 0. What the request runs into (evidence)

1. **The repo-root `design/next-stories/` cannot resolve the web app's dependencies.** The root `node_modules` has no `react`, `react-dom`, `@types/react`, `storybook` or `msw` (`ls node_modules` holds only `@agentdesk @eslint @temporalio @types(node, ws, istanbul*) eslint ... typescript`). pnpm is not hoisted (`.npmrc` is only `auto-install-peers=true`). Vite and tsc look up bare imports from the importing file's folder upward, so `design/next-stories/x/Foo.tsx` importing `react` (or the automatic `react/jsx-runtime`) fails in Storybook, and in `tsc` because `@types/react` is missing. Workarounds (`resolve.dedupe`, `typeRoots`, path hacks for each package) are fragile. **Smallest alternative that keeps the path name: `apps/web/design/next-stories/<slug>/`.** From there, `react` and every other dependency resolve from `apps/web/node_modules`. The Vite alias `@` → `apps/web/src` already applies to any importer (`.storybook/main.ts` `viteFinal`). `tsconfig` `paths` resolve relative to the config that defines them (`apps/web/tsconfig.json`).
2. **Renaming `design/prototype` alone breaks things at runtime:**
   - `apps/web/src/test/coverage.test.ts:7` calls `readFileSync('../../../../design/prototype/project/canvas.json')`. The whole file fails with ENOENT, so all of the Storybook-coverage tests go red.
   - `apps/web/scripts/parity.mjs:11` (`protoDir`) breaks `pnpm parity`.
   - `.prettierignore:10 design/prototype` stops matching, so `prettier --check .` starts scanning 52 MB of board HTML.
   - `.agent/skills/dev-plan/scripts/dev-plan.mjs:258` puts `design/prototype/project/canvas.json` in the `@storybook-registry` token. The same line also has a pre-existing bug: it names `scripts/parity.mjs`, but the real path is `apps/web/scripts/parity.mjs`. `scripts/dev-plan-graph.test.ts:114` uses `scripts/parity.mjs`.
   - Root `eslint.config.mjs` ignores `design/**`, so nothing breaks there.
3. **The test registry forces a prototype board for every screen story.** In `coverage.test.ts`, "has no screen story export that maps to no board or listed state" requires each `screens/*.stories.tsx` export to be in `boardStories` (exactly the canvas.json order) or in `stateStories` (whose `board` must exist in canvas.json). Without new boards, a brand-new screen story fails this test. That needs a third registry (§2 PR 1).
4. **Docs tell agents to read the prototype.** `frontend.md` (§7/§8: spacing "copied from the prototype", the canvas/storyIds/parity rule, regenerating `interactive/`, checklist), `testing.md` table, the `storybook-and-parity.md` runbook, `apps/web/README.md`, `Introduction.mdx`, comments in `mocks/connection.ts`, `screens/runs.stories.tsx`, `screens/storyIds.ts`, and the qa-write-e2e-test-cases skill ("open every prototype board"). Those docs and the new hook would contradict each other.
5. **dev-build has no Storybook step of its own today.** The Storybook work comes from dev-plan's Planner rule F (a "Storybook first" task) and the spec template's blocker. So "dev-build stops building stories" means changing what the Planner emits, plus a promote step and an emptiness check in dev-build.
6. **No other agent config exists.** There is no `.codex/`, and `.claude/settings.json` only enables a plugin. The only existing hooks are the Serena guards (`scripts/serena-guard.mjs`, `scripts/serena-search-guard.mjs`), which `scripts/runner-serena.sh` registers per pod in `.claude/settings.local.json`. Codex and other agents only read `AGENTS.md`.

## 1. New flows

### dev-plan (phase numbers unchanged; phase 3 rewritten)

0 Intake → 1 Brainstorm → 2 Design and spec → **3 Next stories (UI only, gate P1 optional)** → 4 Spec approval (A) → 5 E2E (B, C) → 6 Plan (D) → 7 PR.

Phase 3:
1. **Gate P1** "Draw the next version in Storybook?" Answer No: the spec says "next stories: skipped", and the Planner falls back to today's Storybook-first task (Agent call: keeps the no-prototype path working).
2. **Prepare baseline** (the Prototyper runs the script; no LLM-written code):
   `next-stories.mjs init <slug> --spec <spec>`, then
   `next-stories.mjs chain <slug> <story file> <changed product file>…` for each impacted story or component pair, and
   `next-stories.mjs clone <slug> <product file>…` for extra files such as `@/mocks` fixtures.
3. **Prove the baseline:** `next-stories.mjs verify <slug> --baseline` (byte check plus typecheck plus a render and axe smoke run). Optionally `next-stories.mjs shots <slug>` (pixel equality of product story and clone story). Then the orchestrator commits the baseline locally (`chore(web): clone baseline stories for <slug>`), not pushed. (Agent call: it makes the next-version diff reviewable as one commit.)
4. **Draw the next version:** the Prototyper edits the clones in place, and registers brand-new files with `next-stories.mjs add <slug> <product path>` and removals with `next-stories.mjs remove <slug> <product path>`. It writes code only for the actual design change.
5. **Check:** `next-stories.mjs verify <slug>` (typecheck, eslint on the slug folder, render and axe smoke run).
6. **Serve and review:** the orchestrator starts `pnpm --filter @agentdesk/web exec storybook dev -p <free port> --ci` in the background, then runs `next-stories.mjs urls <slug> --port <p>`. That prints one link per next story, plus `next-stories.mjs diff <slug>` stats.
7. **Gate P2** (template updated): the links, the states per story and `SPEC GAPS`. Changes: resume the Prototyper with the human's words, re-verify, ask again. Drop: `git reset --hard <commit before baseline>` on the spec branch, plus Prototype: no. Yes: stop Storybook; the Spec writer sets `## UI and Storybook › Next stories:` to the manifest path and story list; `stamp`.

Phase 6: Planner rule F is replaced. When a manifest exists, **Task 1 "Promote next stories"** has `**Files:**` generated by `next-stories.mjs files <slug>`: Modify or Create or Delete for each product path, `Modify: apps/web/src/screens/storyIds.ts` when new screen exports exist, and `Delete: apps/web/design/next-stories/<slug>/`. Every UI implementation task depends on Task 1.
Phase 7: the commit and the PR may hold `apps/web/design/next-stories/<slug>/**`, plus the spec and plan. That is 2 commits: the baseline, then "docs(superpowers): add <slug> spec, plan and next stories".

### dev-build

Unchanged phases. Changes:
- **Task 1 "Promote next stories"** is built by an Implementer that runs `next-stories.mjs promote <slug>`. On `CONFLICT` lines it resolves the `git merge-file` markers in those product files only, then `promote <slug> --finish`. It runs the component tests and smoke tests of the touched files, and commits through `commit-task.sh` (it owns the product paths plus the slug folder).
- **3-build "Check each builder reply" step 2:** a Promote task needs no new tests. Its proof is `next-stories.mjs promote` exit 0 or `--finish` exit 0, plus the existing tests passing. (Agent call: it is a mechanical copy; behaviour tests come with the wiring tasks.)
- **Phase 4 gate:** `git -C <checkout> ls-files apps/web/design/next-stories/<slug>` must print nothing, or the gate fails and goes to a fix builder.
- Common mistakes: hand-copying or rewriting next stories with the LLM; writing a story that exists in next-stories.

## 2. File-by-file changes (two PRs; both change agent rules, so both wait for a human)

Agent call: split into PR 1 "retire prototype" and PR 2 "next-stories flow", one concern each, both under 5,000 lines. Renames count roughly 0 lines with `-M`. Each needs a spec and plan pair in `docs/superpowers/` first (AGENTS.md, non-trivial).

### PR 1: retire the HTML prototype

| File | Change |
|---|---|
| `design/prototype/` → `design/archived-prototype/` | `git mv`, 888 files. Internal relative links move together. |
| `design/archived-prototype/.ignore` (new) | `*`, so ripgrep-based Grep and Glob over the repo skip it (Claude Code's Grep uses ripgrep, which reads `.ignore`). |
| `.prettierignore` | `design/prototype` → `design/archived-prototype` |
| `apps/web/src/test/coverage.test.ts` | canvas path → `design/archived-prototype/...` (frozen 682-board list); orphan test also accepts `screenStories`; `storyHref` id test covers them. No assertion is weakened. |
| `apps/web/src/screens/storyIds.ts` | add `screenStories` (title, exportName; no board) for screen stories added after the retirement; fix the doc comment path. |
| `apps/web/scripts/parity.mjs` | `protoDir` → archived path; header says it is legacy and compares only the 682 archived boards. |
| `apps/web/README.md`, `apps/web/src/Introduction.mdx`, comments in `mocks/connection.ts`, `screens/runs.stories.tsx` | path text → archived, marked retired. |
| `.agent/skills/dev-plan/scripts/dev-plan.mjs` | `@storybook-registry` = `apps/web/src/screens/storyIds.ts`, `apps/web/scripts/parity.mjs` (drops canvas.json, fixes the wrong parity path) |
| `scripts/dev-plan-graph.test.ts:114` | use `apps/web/scripts/parity.mjs` |
| `scripts/archived-prototype-guard.mjs` (new) + `scripts/archived-prototype-guard.test.ts` | the hook (§4); tests run under `pnpm test:scripts`. |
| `.claude/settings.json` | register the hook under `hooks.PreToolUse`. Committed, so it applies to every Claude session in the repo; it merges with the pod's `settings.local.json`. |
| `AGENTS.md` | one rule under Repo or Rules: "`design/archived-prototype/` is retired: never read, search or cite it. UI truth is Storybook (`apps/web/src/{ds,components,screens}`); planned UI is `apps/web/design/next-stories/<slug>/`." |
| `docs/conventions/frontend.md` | §6 spacing "copied from existing components and tokens", not from the prototype; §7 screen export names (board names are legacy, `screenStories` for new ones); §8 parity is legacy, canvas/interactive rules removed, plus a "Next stories" rule (see PR 2); checklist. Point the "Source of truth" line at the new flow. |
| `docs/conventions/testing.md` rows 22, 24 | "every prototype board has a story" → "every archived board or registered screen story"; parity is legacy. |
| `docs/runbooks/storybook-and-parity.md`, `docs/runbooks/README.md` | parity section marked legacy; PR 2 adds a "Next stories" section. |
| `.agent/skills/qa-write-e2e-test-cases/{SKILL.md,agent-prompts.md,guides/*.md,schemas.md}` | drop "prototype boards" from the source lists (11 places). Agent call: next stories are code, which this skill already must not read; labels come from the spec's UI section. |
| `.agent/skills/dev-plan/prompts/areas/{ui-ux,business}.md`, `prompts/test-planner.md` | stop citing prototype boards; ui-ux reads existing stories instead. |
| `docs/superpowers/{specs,plans}/*` (40 files) | **unchanged.** Agent call: historical records; the old paths are dead links by design. |
| `design/parity-notes.md` | stays; add one line at the top: legacy, about archived boards. |

### PR 2: the next-stories flow

| File | Change |
|---|---|
| `.agent/skills/dev-plan/scripts/next-stories.mjs` (new) | the script (§3). Uses only Node built-ins, `git`, and root `typescript` (already a root devDependency) for import parsing. |
| `scripts/next-stories.test.ts` (new) | temp git repos, no network: clone, rewrite, verify `--baseline`, title prefix, promote (fast path, merge-file clean, conflict, add, delete), `files` output. |
| `apps/web/design/next-stories/tsconfig.json` (new) | `extends ../../tsconfig.json`, `include: ["./**/*"]` (types such as `vite/client` and the `@/*` paths are inherited). Only the script runs it; the CI `tsc --noEmit` (root include list) does not see the clones. |
| `apps/web/design/next-stories/vitest.config.ts` + `smoke.test.tsx` (new) | merges `../../vite.config.ts` with `test.include: ['design/next-stories/smoke.test.tsx']`. The smoke test globs `./*/**/*.stories.tsx`, filters by `NEXT_STORIES_SLUG`, and runs the same render and axe check as `src/test/stories.smoke.test.tsx`. It is not in the default vitest include (`src/**`), so CI never runs it. |
| `apps/web/.storybook/main.ts` | `stories` gains `'../design/next-stories/**/*.stories.tsx'` |
| `apps/web/.storybook/preview.ts` | `storySort.order` gains `'Next'` |
| `apps/web/eslint.config.js` | no change: clones are linted like product code, which is cheap and safe because the rules are not type-aware. |
| `.agent/skills/dev-plan/SKILL.md` | overview, phase 3 line ("Next stories"), Prototyper role text. Flag `--prototype-tier` kept (Agent call: no rename churn). |
| `.agent/skills/dev-plan/phases/3-prototype.md` | rewritten as §1 phase 3 (file name kept so links hold). |
| `.agent/skills/dev-plan/prompts/prototyper.md` | rewritten: run the script for every copy or move; edit only clones or `add`ed files in `apps/web/design/next-stories/<slug>/`; never touch `apps/web/src`; tokens only; every state the spec names, with stories. |
| `.agent/skills/dev-plan/templates/replies.md` | Prototyper reply: `MANIFEST:`, `STORIES:` (title#export: state), `CHECK:` (verify output line), `SPEC GAPS:`. |
| `.agent/skills/dev-plan/templates/asks.md` | P1 and P2 wording; "Prototype results" → Storybook links; Tiers ask wording. |
| `.agent/skills/dev-plan/templates/spec-sections.md` | UI section: `Next stories: apps/web/design/next-stories/<slug>/ (stories: …) \| skipped`; blocker rewritten: "Task 1 promotes the next stories; no UI task starts before it" (old Storybook-first text kept for the skipped case). |
| `.agent/skills/dev-plan/prompts/spec-writer.md`, `prompts/resumes.md` (Spec writer P2 yes, Prototyper) | boards → next stories. |
| `.agent/skills/dev-plan/prompts/planner.md` rule F | as §1 phase 6, with the `files` command output pasted verbatim. |
| `.agent/skills/dev-plan/phases/{0-intake,2-design-and-spec,4-spec-approval,6-plan,7-pr-and-report}.md` | resume "gate P2 first when the spec lists next stories"; phase 7 step 1/6 allow-list adds the slug folder; 2 commits. |
| `.agent/skills/dev-plan/prompts/pr-agent.md` | `{BOARDS}` → `{NEXT_STORIES}`; the PR has code under `apps/web/design/next-stories/<slug>/`. |
| `.agent/skills/dev-plan/reference/common-mistakes.md` | replace the canvas.json items; add "copying files with the LLM", "editing `apps/web/src` during planning". |
| `.agent/skills/dev-build/phases/3-build.md`, `phases/4-verify.md`, `prompts/implementer.md`, `reference/common-mistakes.md` | §1 dev-build changes. |
| `.agent/skills/create-pr/SKILL.md` | Screenshots line: "or the next-stories titles". |
| `docs/runbooks/storybook-and-parity.md` | "Next stories" section with the commands. |
| `docs/runbooks/agent-model-tiers.md` | Prototyper description. |

## 3. The script: `next-stories.mjs`

Run from the checkout: `node <main>/.agent/skills/dev-plan/scripts/next-stories.mjs <cmd> …`. It prints `KEY=value` lines like `dev-plan.mjs` does. Exit codes: 0 ok, 2 usage, 3 conflict or mismatch, 1 technical.

**Layout (mirror):** product `apps/web/src/<p>` maps to `apps/web/design/next-stories/<slug>/src/<p>`. Because of the mirror, a relative import between two clones stays valid both in the clone tree and after promotion.

**Import rewrite rules** (TypeScript AST; only module specifiers of `import`, `export … from` and `import()` are touched; `?raw` and other queries are kept):
- a specifier that resolves to a cloned file → the relative path to its clone (`@/components/Row` → `../components/Row`, or stays relative);
- a relative specifier that resolves to a non-cloned product file → `@/<path>` (`./Row.module.css` → `@/components/Row.module.css`);
- `@/…` to non-cloned files, and bare packages, stay as they are.

Every rewrite is recorded `{from, to}` per file. Cloning a component also clones its sibling `.module.css`. Cloning a barrel (`index.ts`) works the same way: its re-exports of non-cloned files become `@/…`. Importers are never split.

**Story titles:** the default-export `title: 'X'` → `'Next/<slug>/X'` (recorded), so story ids never clash with the originals.

**Commands**
- `init <slug> --spec <path>`: creates the folder and the manifest with `base = git rev-parse HEAD` (a commit on main, because the spec branch is cut from `origin/main`).
- `chain <slug> <story file> <changed file>…`: builds the import graph from the story file. It clones every file on any import path from the story to each changed file (descendants of the story ∩ ancestors of the target), plus sibling CSS, then rewrites all clones. This answers "clone what changes plus what must be cloned so importers pick up the changed child".
- `clone <slug> <file>…`: clones single files (for example `@/mocks` fixtures) and rewrites the existing clones that import them.
- `add <slug> <product path>` / `remove <slug> <product path>`: registers a new file (it must not exist in the product) or a deletion.
- `verify <slug> [--baseline]`: with `--baseline`, it re-derives every `clone` entry from `git show <base>:<product>` plus the recorded rewrites and title, and requires byte equality (exit 3 lists the files that differ). Both modes then run `tsc -p apps/web/design/next-stories/tsconfig.json`, `eslint` on the slug folder, and the next-stories smoke vitest (`NEXT_STORIES_SLUG=<slug>`).
- `shots <slug>` (optional; needs Chromium as in parity): from `storybook-static`, screenshots each clone story and its product story, and requires byte-equal PNGs. Agent call: optional, because the byte check plus typecheck already proves the baseline by construction.
- `urls <slug> --port <p>`: one `http://localhost:<p>/?path=/story/<id>` per clone story export (`toId` from `storybook/internal/csf`, loaded with `createRequire(apps/web/package.json)`).
- `diff <slug>`: the derived baseline vs the current clones, as a unified diff with stats.
- `files <slug>`: the plan `**Files:**` lines for the Promote task.
- `promote <slug>`: for each entry, reverse the recorded rewrites and the title, then:
  - `clone`: if the product blob equals `baseBlob`, overwrite. Otherwise run `git merge-file -p --diff3 <current product> <base blob> <next>`. Exit >0 is a `CONFLICT=<path>` (markers written to the product file).
  - `add`: write it; `CONFLICT` if the product path exists now.
  - `delete`: `git rm` if the blob equals `baseBlob`, else `CONFLICT`.
  - It appends new `Screens/*` exports to `storyIds.ts › screenStories` (text insert before `} as const`).
  - With no conflict it runs `git rm -r` on the slug folder and prints `PROMOTED=n`. With conflicts it leaves the folder; `promote <slug> --finish` checks that no markers remain, then removes the folder.
- `status <slug>`: each entry with `product-moved: yes|no` since base.

**Manifest** `apps/web/design/next-stories/<slug>/manifest.json`:
```json
{ "slug": "webhook-tips", "spec": "docs/superpowers/specs/2026-12-12-webhook-tips-design.md",
  "base": "b5521f27…", "titlePrefix": "Next/webhook-tips/",
  "files": [
    { "op": "clone", "product": "apps/web/src/components/ConnectionRow.tsx", "next": "src/components/ConnectionRow.tsx",
      "baseBlob": "<sha1>", "rewrites": [{ "from": "./ConnectionRow.module.css", "to": "@/components/ConnectionRow.module.css" }] },
    { "op": "clone", "product": "apps/web/src/screens/connections.stories.tsx", "next": "src/screens/connections.stories.tsx",
      "baseBlob": "<sha1>", "rewrites": [ … ], "title": { "from": "Screens/Connections", "to": "Next/webhook-tips/Screens/Connections" } },
    { "op": "add", "product": "apps/web/src/components/WebhookTip.tsx", "next": "src/components/WebhookTip.tsx" },
    { "op": "remove", "product": "apps/web/src/components/OldTip.tsx", "baseBlob": "<sha1>" }
  ] }
```

## 4. The hook

`scripts/archived-prototype-guard.mjs`, in the same shape as `serena-guard.mjs` (it reads the event from stdin; on a match it prints `permissionDecision: "deny"` with a reason; on unparseable input it allows). It is registered in `.claude/settings.json`:
```json
"hooks": { "PreToolUse": [ { "matcher": "Read|Grep|Glob|Bash|Edit|Write|NotebookEdit|mcp__serena__.*",
  "hooks": [ { "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR\"/scripts/archived-prototype-guard.mjs" } ] } ] }
```
It denies when a path-like field (`file_path`, `path`, `notebook_path`, `relative_path`, `pattern`, `glob`) or the Bash `command` contains the segment `archived-prototype`, case-insensitive, also with `\` separators. It checks no content fields, so writing the string into a doc is allowed. Agent call: there is no bypass comment; renames and maintenance are human work.

**It can block:** direct reads, searches, globs and edits that name the folder, through Claude tools, Serena and shell.

**It cannot block:**
- a recursive search from a parent (`grep -r x design/`, `find .`, `git grep`, Serena `search_for_pattern` at the root); `.ignore` covers the ripgrep-based Grep, Glob and `rg` only;
- obfuscated paths (`design/*-prototype`, variables);
- reads done by programs: `coverage.test.ts`, `parity.mjs`;
- non-Claude agents (Codex has no hook here; it only gets the AGENTS.md rule);
- a user who disables hooks.

## 5. Risks

- **Main holds next-stories folders for specs not yet built.** A later product change can break such a clone; its type and render errors stay out of CI because typecheck and vitest exclude it, and they show up at promote time. Mitigation: `promote` merges against `base`, and `verify` runs again in the Promote task. Storybook dev still lists those folders under `Next/`, and a stale folder can break a local `build-storybook`.
- **Two specs that touch the same file:** the second promote merges on top of the first and may conflict. That is handled by `merge-file`, and an LLM resolves the conflict, which costs tokens.
- **Size:** the baseline commit can be large (`desk.stories.tsx` alone has 2,276 lines), and the promote PR deletes the same amount. Both PRs state a size reason; reviewers read the second commit or `next-stories.mjs diff`.
- **What next stories can change:** only presentational code (`ds`, `components`, `screens`, `mocks`). Contracts, MSW handlers, routes and `.storybook/preview.ts` cannot be drawn there (preview's MSW loader uses product handlers). Screens take fixtures as props, per `frontend.md`.
- **Component tests (`*.test.tsx`) are not cloned.** After promote they may fail where the design changed behaviour; the Promote task or a wiring task fixes them.
- **The Storybook link is `localhost`.** On a runner pod the human needs a port-forward.
- **Coverage:** clones live outside `src/**`, the only path in the coverage include list, so the 80% changed-lines gate and the baseline do not measure them (`scripts/patch-coverage.ts` only measures files in the reports). Promoted files are measured in the dev-build PR as usual.
- **E2E:** the change is skills and scripts. It is proven by `scripts/*.test.ts` and the web unit tests; there is no user-visible behaviour for Playwright, and the PR says so.

## Needs approval

None. No new package, image, action or binary: `typescript`, `storybook`, `vitest`, `playwright` and `git merge-file` are already in use.
