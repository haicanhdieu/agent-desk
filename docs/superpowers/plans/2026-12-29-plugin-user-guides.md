<!-- dev-plan: kind=plan id=plugin-user-guides rev=1 hash=53ba86d981b8 spec=docs/superpowers/specs/2026-12-29-plugin-user-guides-design.md spec-hash=4a5bbb4fc0bd -->
# Plugin User Guides Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every connect method, login method and agent credential choice has a user guide, stored with its plugin, that opens in a dialog from its form, with this deployment's address filled in; the GitHub App fields show the connections callback URL with Copy.

**Architecture:** Guide text is plugin manifest data (`docs/user-guides/*.md` read by the manifest) carried on the existing catalog DTOs. The server fills `<PUBLIC_ORIGIN>`, the web fills `<slug>` and renders the Markdown as-is with Streamdown. No new route, table, permission or config.

**Tech Stack:** TypeScript, Zod, NestJS, React, `streamdown` (existing), `node:fs`, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-29-plugin-user-guides-design.md`. Executors read both. Its "Business rules" (BR-n) and "E2E requirements" (TC-n.m) are the source of required content and cases.

## Global Constraints

- No new dependency. No new route, permission, migration, env var or Helm change.
- Tests: cases only. Every run names the file and the cases (`-t` / `-g`). No network in tests.
- Before every commit: `devbox run fix` until it prints `fix: clean.`. Before done: `pnpm typecheck`.
- Commits are Conventional Commits with the package as scope. The PR is `review:sensitive` (connect callback URL) and waits for a human (CI change).
- A guide is at most 40,000 characters. Optional fields only; `CONTRACT_VERSION` goes `2.20.0` to `2.21.0`.
- Generic code holds no provider names. `docsUrl`, `guidance.docsUrl`, the Sources "Setup guide" link, existing field help, notes and "Before you start" steps stay, except where a task says otherwise.
- Copy, verbatim: "Not sure what to set up at {name}?", "Read the setup guide", "{name} setup guide: {choice label}" / "{name} setup guide", "OpenCode setup guide: No sign-in", "Close", "Loading the guide", "Could not load the guide", "Try again", "Callback URL", region label "Guide".
- Guide files: `plugins/<plugin>/docs/user-guides/<file>.md`, `connect-<name>.md` or `sign-in-<name>.md`, one self-contained file per choice, no includes, text only, no images.
- Guide authoring: placeholders only inside backticks or code blocks; links absolute `https`; server placeholder is exactly `<PUBLIC_ORIGIN>`; `<slug>` only in login guides; no operator, `.env` or code details (link a runbook instead); no credential-shaped text; no "(to be checked)" marks.
- Every guide shows each item that applies to its own choice (issue #751): who can do it (role in Agent Desk and at the provider); which method to choose and whose name appears on comments and pull requests, with one line on when the other choice fits; numbered steps at the provider with exact field names and values; a table of each Agent Desk field (where to find it, required or optional, secret or not); minimum permissions or scopes and why; polling or webhook with the webhook steps; how to check it works; map provider users afterwards (a comment from an unmapped person starts no run); expiry, replacing a credential and disconnecting; common errors with fixes; an `## Official docs` section, one bullet per link as `- [Title](https://...), checked YYYY-MM-DD`.
- Guide facts come from the providers' latest official docs (fetch them while writing; no live-screen check). Where the docs differ from the issue's wording of a provider fact, follow the docs and note it for the PR. Claims about Agent Desk are checked against the code. Draft texts to start from (not a source of required content): `apps/web/src/mocks/guides.ts` once Task 1 is merged, before that `apps/web/design/next-stories/plugin-user-guides/src/mocks/guides.ts`.
- Each value a person pastes or uploads has its own bullet that starts `**<exact manifest label>**` and gives: the exact command or page, what to copy, whether it is shown once, what to do if it is not there (BR-47).
- Do not copy the two stale statements in `docs/runbooks/README.md:30` and `docs/runbooks/platform-setup.md:108`.
- `devbox run fix` reformats Markdown tables: content assertions on table rows use `\s*` between cells.
- Manifests read a guide with exactly this shape (one local helper per plugin):

```ts
const guide = (file: string): string =>
  readFileSync(new URL(`../docs/user-guides/${file}`, import.meta.url), 'utf8');
```

## Review Focus

- Escape while the guide is open over typed secrets: only the guide closes (Task 11 component tests, Task 13 e2e).
- A mistyped placeholder in a guide (`<PUBLIC-ORIGIN>`, `<public_origin>`, a bare `<KEY>`) shows raw or vanishes silently: `guideProblems` flags it (Task 2).
- `PUBLIC_ORIGIN` with one or several trailing slashes: guide, callback field and `redirect_uri` stay identical with no `//` (Task 2).
- A typed slug holding `$&` or other replacement patterns appears literally in the login guide (Task 11).
- A saved OpenCode agent with no credential, opened in Edit or View, shows the no sign-in guide, not the first type's (Task 12).

---

<!-- dev-plan:graph:begin -->
## Task graph

Generated by `dev-plan.mjs graph --write` from each task's **Depends on:** line. Do not edit it by hand.
Tasks in the same wave touch no common file and can be built in parallel; a task starts when everything it depends on is merged.

| Wave | Task | Depends on |
| ---- | ---- | ---------- |
| 1 | Task 1: Promote next stories | none |
| 1 | Task 2: Guide fields, from the manifest schema to the API response | none |
| 2 | Task 3: GitHub connection guides, callback and App note | Task 2 |
| 2 | Task 4: GitLab connection guides | Task 2 |
| 2 | Task 5: Jira and Trello guides | Task 2 |
| 2 | Task 6: Five sign-in guides | Task 2 |
| 2 | Task 7: Claude Code guides | Task 2 |
| 2 | Task 8: Codex guides | Task 2 |
| 2 | Task 9: OpenCode guides | Task 2 |
| 2 | Task 10: GuideLink and GuideDialog tests and the provider-agnostic guard | Task 1 |
| 2 | Task 11: Connect pane and login forms on real data | Task 1, Task 2 |
| 2 | Task 12: Agent pane and project setup guide tests | Task 1, Task 2 |
| 3 | Task 13: Mock e2e | Task 11 |
| 3 | Task 14: Prove the real path (API integration and local e2e) | Task 2, Task 3, Task 5, Task 6, Task 7, Task 8, Task 9, Task 11 |
| 3 | Task 15: Index, CI classification, runbooks and ADRs | Task 2, Task 3, Task 4, Task 5, Task 6, Task 7, Task 8, Task 9, Task 11 |

```mermaid
graph LR
  T1["1: Promote next stories"]
  T2["2: Guide fields, from the manifest schema to the API response"]
  T3["3: GitHub connection guides, callback and App note"]
  T4["4: GitLab connection guides"]
  T5["5: Jira and Trello guides"]
  T6["6: Five sign-in guides"]
  T7["7: Claude Code guides"]
  T8["8: Codex guides"]
  T9["9: OpenCode guides"]
  T10["10: GuideLink and GuideDialog tests and the provider-agnostic guard"]
  T11["11: Connect pane and login forms on real data"]
  T12["12: Agent pane and project setup guide tests"]
  T13["13: Mock e2e"]
  T14["14: Prove the real path (API integration and local e2e)"]
  T15["15: Index, CI classification, runbooks and ADRs"]
  T2 --> T3
  T2 --> T4
  T2 --> T5
  T2 --> T6
  T2 --> T7
  T2 --> T8
  T2 --> T9
  T1 --> T10
  T1 --> T11
  T2 --> T11
  T1 --> T12
  T2 --> T12
  T11 --> T13
  T2 --> T14
  T3 --> T14
  T5 --> T14
  T6 --> T14
  T7 --> T14
  T8 --> T14
  T9 --> T14
  T11 --> T14
  T2 --> T15
  T3 --> T15
  T4 --> T15
  T5 --> T15
  T6 --> T15
  T7 --> T15
  T8 --> T15
  T9 --> T15
  T11 --> T15
```
<!-- dev-plan:graph:end -->

### Task 1: Promote next stories

**Depends on:** none

**Files:**

- Modify: `apps/web/src/components/AgentPane.module.css`
- Modify: `apps/web/src/components/AgentPane.stories.tsx`
- Modify: `apps/web/src/components/AgentPane.tsx`
- Modify: `apps/web/src/components/ConnectPane.module.css`
- Modify: `apps/web/src/components/ConnectPane.stories.tsx`
- Modify: `apps/web/src/components/ConnectPane.tsx`
- Create: `apps/web/src/components/GuideDialog.module.css`
- Create: `apps/web/src/components/GuideDialog.stories.tsx`
- Create: `apps/web/src/components/GuideDialog.tsx`
- Create: `apps/web/src/components/GuideLink.module.css`
- Create: `apps/web/src/components/GuideLink.stories.tsx`
- Create: `apps/web/src/components/GuideLink.tsx`
- Modify: `apps/web/src/components/LoginMethodDialog.module.css`
- Modify: `apps/web/src/components/LoginMethodDialog.stories.tsx`
- Modify: `apps/web/src/components/LoginMethodDialog.tsx`
- Modify: `apps/web/src/components/SkillPreview.module.css`
- Modify: `apps/web/src/components/SkillPreview.stories.tsx`
- Modify: `apps/web/src/components/SkillPreview.tsx`
- Modify: `apps/web/src/components/index.ts`
- Create: `apps/web/src/components/markdownParts.tsx`
- Modify: `apps/web/src/mocks/agent.ts`
- Modify: `apps/web/src/mocks/dto/loginMethods.ts`
- Modify: `apps/web/src/mocks/dto/plugins.ts`
- Modify: `apps/web/src/mocks/dto/providers.ts`
- Create: `apps/web/src/mocks/guides.ts`
- Modify: `apps/web/src/mocks/index.ts`
- Modify: `apps/web/src/mocks/types.ts`
- Modify: `apps/web/src/screens/PlatformLoginMethods.tsx`
- Modify: `apps/web/src/screens/ProjectConnections.tsx`
- Modify: `apps/web/src/screens/Setup2.tsx`
- Modify: `apps/web/src/screens/connections.stories.tsx`
- Modify: `apps/web/src/screens/platform.stories.tsx`
- Modify: `apps/web/src/screens/setup.stories.tsx`
- Modify: `apps/web/src/screens/storyIds.ts`
- Delete: `apps/web/design/next-stories/plugin-user-guides/`

**Interfaces:**

- Produces: `GuideLink({ name, onOpen })`; `GuideDialog({ name, choice?, guide, onClose, load? })` with `type GuideMarkdownModule`; `markdownParts.tsx` (default `GuideMarkdown({ value })`, `Link`, `ImageAsText`); local types `GuidedConnectMethod`, `GuidedProviderDto` (ConnectPane), `GuidedLoginPluginView` (LoginMethodDialog); `AgentKindView.credentialTypes[].guide`, `AgentKindView.noCredentialGuide`; mocks `connectGuides`, `agentGuides`, `loginGuides`, `guidedProviderFixtures`, `guidedLoginPlugins`, `agentKindViewsGuided`.

- [x] **Step 1:** Run `node /Users/minhnguyen/Working/agent-desk/.agent/skills/dev-plan/scripts/next-stories.mjs promote plugin-user-guides`. Never copy or retype a next file.
- [x] **Step 2:** On `CONFLICT=` lines, resolve the markers in those files only, then run `... next-stories.mjs promote plugin-user-guides --finish`.
- [x] **Step 3:** Run `pnpm typecheck` (passes) and the tests and stories of the touched files, by case: `pnpm --filter @agentdesk/web exec vitest run src/components/ConnectPane.test.tsx -t "<case>"`, the same for `AgentPane.test.tsx`, `SkillPreview` and `screens/setup.test.tsx` cases that render the changed components. Expected: PASS.
- [x] **Step 4:** Commit `feat(web): promote plugin user guide stories`.

---

### Task 2: Guide fields, from the manifest schema to the API response

**Depends on:** none

**Files:**

- Modify: `packages/plugin-sdk/src/manifest.ts`
- Modify: `packages/plugin-sdk/src/login.ts`
- Modify: `packages/plugin-sdk/src/login.test.ts`
- Modify: `packages/plugin-sdk/src/agent.ts`
- Modify: `packages/plugin-sdk/src/agent.test.ts`
- Modify: `packages/plugin-sdk/src/version.ts`
- Modify: `packages/plugin-sdk/src/testkit/checks.ts`
- Modify: `packages/plugin-sdk/src/testkit/index.ts` (one export line; not in the spec tree)
- Modify: `packages/plugin-sdk/test/schemas.test.ts`
- Modify: `packages/plugin-sdk/test/testkit.test.ts` (version pin and helper cases; not in the spec tree)
- Modify: `packages/contracts/src/schemas/providers.ts`
- Modify: `packages/contracts/src/schemas/providers.test.ts`
- Modify: `packages/contracts/src/schemas/plugins.ts`
- Modify: `packages/contracts/src/schemas/plugins.test.ts`
- Modify: `packages/contracts/src/schemas/login-methods.ts`
- Modify: `packages/contracts/src/schemas/login-methods.test.ts`
- Create: `packages/core/src/providers/guide.ts`
- Modify: `packages/core/src/providers/to-dto.ts`
- Modify: `packages/core/src/providers/index.ts`
- Test: `packages/core/test/providers/to-dto.test.ts`
- Modify: `apps/api/src/connections/connections.service.ts`
- Modify: `apps/api/src/plugins/plugins.service.ts`
- Modify: `apps/api/src/login-methods/login-methods.service.ts`

**Interfaces:**

- Produces, plugin SDK:
  - `ConnectMethod.guide?: string` (both kinds, max 40,000); redirect kind `callback?: { label: string; help: string }`. No provider root `guide`.
  - `AgentCapabilities.credentialTypes[].guide?: string`, `AgentCapabilities.noCredentialGuide?: string` (no refinement).
  - `LoginManifest.guide?: string`.
  - `CONTRACT_VERSION = '2.21.0'`.
  - `guideProblems(markdown: string): string[]` from `@agentdesk/plugin-sdk/testkit`; `[]` means safe.
- Produces, contracts: `ConnectMethodDto.guide?: string` (both kinds); redirect `callback?: { label: string; value: string; help: string }`; `AgentPluginDto.capabilities.credentialTypes[].guide?: string`, `.capabilities.noCredentialGuide?: string`; `LoginPluginDto.guide?: string`. All strings `min(1)`, no length cap (filled text may pass 40,000).
- Produces, core (exported from `@agentdesk/core`): `fillGuide(text: string, publicOrigin: string): string`; `connectCallbackUrl(publicOrigin: string, providerId: string): string`; `toProviderDto(p, { publicOrigin })` fills guides and `callback.value`.

- [x] **Step 1: Failing SDK tests.** In `schemas.test.ts`, `login.test.ts`, `agent.test.ts`: each new field parses; `guide: ''` and a 40,001 character guide fail; 40,000 passes; `callback` without `help` fails. Change the three `2.20.0` pins to `2.21.0`. In `testkit.test.ts`:

```ts
const OK = 'Use `<PUBLIC_ORIGIN>` and `<KEY>`.\n\n## Official docs\n\n- [Docs](https://example.com), checked 2026-12-29\n';
it('accepts a safe guide', () => expect(guideProblems(OK)).toEqual([]));
it.each([
  ['bare placeholder', 'Open <slug>.'],
  ['mistyped placeholder', '`<PUBLIC-ORIGIN>`'],
  ['relative link', '[x](/docs/a.md)'],
  ['http link', '[x](http://example.com)'],
  ['image', '![x](https://example.com/a.png)'],
  ['token', '`ghp_abcdefghijklmnopqrstuvwxyz0123456789`'],
  ['operator detail', 'Set GITLAB_BASE_URL.'],
  ['env file', 'Edit your .env file.'],
  ['draft mark', 'Shown once (to be checked).'],
])('flags a %s', (_n, bad) => expect(guideProblems(`${bad}\n\n${OK}`)).not.toEqual([]));
it('flags a guide with no dated official docs', () => expect(guideProblems('text')).not.toEqual([]));
it('allows the user-machine terms', () =>
  expect(guideProblems(`\`CODEX_HOME=~/.codex-agentdesk\` \`~/.codex\` \`auth.json\` \`opencode auth export\` public \`https\`\n\n${OK}`)).toEqual([]));
```

- [x] **Step 2:** Run those cases; expected FAIL (unknown field stripped, `guideProblems` not exported).
- [x] **Step 3: Implement the SDK.** `guideProblems` rules: over 40,000 characters; after removing fenced and inline code, any `<...>` or `![`, and any Markdown link target not starting `https://`; anywhere, a `<PUBLIC...>` that is not exactly `<PUBLIC_ORIGIN>` (case-insensitive match); a token shape (`gh[pousr]_`, `github_pat_`, `glpat-`, `sk-`, `ATATT`, `eyJ`, `whsec_` followed by 16+ token characters, or a `BEGIN ... PRIVATE KEY` line); with link targets removed, an operator or code term (`.env` as a file name, `PROVIDER_PLUGINS`, `GITLAB_BASE_URL`, `ANTHROPIC_BASE_URL`, `kubectl`, `k3s`, `devbox`, `apps/api`, `apps/web`, `apps/worker`, `packages/core`, `packages/contracts`; not a bare `apps/`, which provider URLs such as `trello.com/apps/admin` need); `to be checked`; no `## Official docs` section holding an `https` link and `checked \d{4}-\d{2}-\d{2}`. In `runContractChecks`, add a check that every `connect[].guide` present has no problems.
- [x] **Step 4: Failing contract and core tests.** Contract tests: each DTO keeps the new field after parse. `to-dto.test.ts`, using a stub package whose manifest has a redirect method with `guide` and `callback` and a form method with `guide`:

```ts
it('fills the public origin without trailing slashes and leaves other placeholders', () => {
  expect(fillGuide('`<PUBLIC_ORIGIN>/a` `<slug>` `<KEY>`', 'https://desk.test//')).toBe(
    '`https://desk.test/a` `<slug>` `<KEY>`',
  );
});
it('builds the connect callback URL', () =>
  expect(connectCallbackUrl('https://desk.test/', 'github')).toBe('https://desk.test/api/connections/github/callback'));
```

Also assert: `toProviderDto(p, { publicOrigin: 'https://desk.test/' })` gives each method its own filled guide and `callback.value === connectCallbackUrl(...)`; without `publicOrigin` there is no `callback`; a method with no guide has no `guide` key.

- [x] **Step 5:** Run; expected FAIL.
- [x] **Step 6: Implement.** `guide.ts` holds both helpers (`replaceAll` with a function replacer; strip `/\/+$/`; `encodeURIComponent` the id). `to-dto.ts` must build `callback` field by field (the manifest shape has no `value`). `ConnectionsService.redirectUri` returns `connectCallbackUrl(this.config.PUBLIC_ORIGIN, provider.manifest.id)`. `plugins.service.effectiveFor` fills `credentialTypes[].guide` and `noCredentialGuide` (the spread must not pass them unfilled). `LoginMethodsService.listPlugins` adds the filled `guide` when present. The API mapping is proved against real guides in Task 14.
- [x] **Step 7:** Run the Step 1 and 4 cases plus the existing `toProviderDto` cases, then `pnpm typecheck`. Expected: PASS.
- [x] **Step 8:** Commit `feat(contracts): carry setup guides and the connect callback URL`.

**Guide content tasks (3 to 9).** Each plugin's `test/contract.test.ts` gets, besides the task's own facts, these cases (write them once per plugin, over its guides):

```ts
it('every choice has a safe guide, and no two are the same', () => {
  const guides = allGuides(); // taken from the manifest, never a file list
  for (const g of guides) expect(guideProblems(g ?? 'missing')).toEqual([]);
  expect(new Set(guides).size).toBe(guides.length);
});
it('each value the manifest asks for has its own steps', () => {
  for (const [g, label] of valuesByGuide()) expect(g).toContain(`**${label}**`);
});
```

`guideProblems` covers BR-14 and BR-20's links and date. For each link record URL and date for the PR description.

---

### Task 3: GitHub connection guides, callback and App note

**Depends on:** Task 2

**Files:**

- Create: `plugins/github-scm/docs/user-guides/connect-github-app.md`
- Create: `plugins/github-scm/docs/user-guides/connect-github-token.md`
- Modify: `plugins/github-scm/src/manifest.ts`
- Test: `plugins/github-scm/test/contract.test.ts`

**Interfaces:**

- Consumes: `guide`, `callback`, `guideProblems` (Task 2).
- Produces: GitHub methods `app` and `token` each with `guide`; `app` with `callback`.

- [x] **Step 1: Failing tests** (change the `2.19.0` pin to `2.21.0`), with `app`/`token` the two guides:

```ts
expect(appMethod.callback).toEqual({
  label: 'Callback URL',
  help: 'Add it as a Callback URL in your GitHub App if you fill in Client ID and Client secret.',
});
expect(appMethod.note).toBe(
  'The App must be installed on the GitHub account that owns the repositories you want to use. Grant the App these repository permissions: Contents (Read and write), Issues (Read and write), and Pull requests (Read and write), and this organization permission: Members: read. For webhooks, connect first, then use Configure webhook and subscribe to Issue comments.',
);
expect(app).toMatch(/organi[sz]ation[^.]*(create[^.]*under|any account)/i); // BR-23
expect(app).toMatch(/\|\s*Homepage URL\s*\|\s*`<PUBLIC_ORIGIN>`/); // BR-24
expect(app).toMatch(/Setup URL[^\n]*optional|optional[^\n]*Setup URL/i); // BR-25
expect(app).toContain('`<PUBLIC_ORIGIN>/api/connections/github/callback`');
expect(app).toMatch(/finds the installation itself/);
for (const t of ['github.com/settings/apps', 'Generate a private key', 'Generate a new client secret', 'application/json', 'Issue comments', 'Configure webhook', 'Generate', 'Members', 'redirect_uri', '/auth/callback/']) expect(app).toContain(t); // BR-59, BR-64
expect(app).not.toMatch(/fine-grained|classic token|`repo` scope/i); // BR-46
for (const t of ['github.com/settings/personal-access-tokens/new', 'Contents', 'Pull requests', 'Metadata', '`repo`', 'approv', 'admin']) expect(token).toContain(t);
expect(token).not.toMatch(/App ID|Private key|Client secret|App slug/); // BR-46
```

`valuesByGuide` is every `setup[].label` for `app` and `fields[].label` for `token`.

- [x] **Step 2:** `pnpm --filter @agentdesk/plugin-github-scm exec vitest run test/contract.test.ts -t "guide|callback|note|contract"`; expected FAIL.
- [x] **Step 3: Write both guides** from the official GitHub docs. App: the App value table from the issue (Homepage URL, Callback URL, Setup URL, Webhook off at creation, repository permissions, organization Members: read); where each of App ID, App slug, Private key, Client ID, Client secret comes from; Client ID and secret optional and empty is simplest; install and owner approval; webhook after connecting (secret from **Generate** in Configure webhook, `application/json`, Issue comments, 16+ characters); the sign-in URL differs from the connections callback; errors (`redirect_uri`, slug mismatch, wrong key file, approval pending, repository missing). Token: fine-grained permissions and classic `repo`, organization approval, fine-grained limits, runs act as a person, webhook added in the repository's settings (needs repository admin), errors for token permissions, approval, repository missing. No App steps.
- [x] **Step 4: Manifest:** `contractVersion: '2.21.0'`, `guide` per method, `callback`, the note above. Change nothing else.
- [x] **Step 5:** Run Step 2's command and `test/manifest.test.ts -t "installation and the permissions"`. Expected: PASS.
- [x] **Step 6:** Commit `feat(github-scm): add connection guides and the callback URL`.

---

### Task 4: GitLab connection guides

**Depends on:** Task 2

**Files:**

- Create: `plugins/gitlab-scm/docs/user-guides/connect-gitlab-bot.md`
- Create: `plugins/gitlab-scm/docs/user-guides/connect-gitlab-token.md`
- Modify: `plugins/gitlab-scm/src/manifest.ts`
- Test: `plugins/gitlab-scm/test/contract.test.ts`
- Modify: `plugins/gitlab-scm/test/connect.test.ts` (version pin only; not in the spec tree)

**Interfaces:**

- Consumes: `guide`, `guideProblems` (Task 2).
- Produces: methods `bot` and `pat` each with `guide`.

- [x] **Step 1: Failing tests** (pin `2.4.0` to `2.21.0` in `connect.test.ts`):

```ts
expect(botTokenField.help).toContain('A group access token connects, but runs cannot use it.'); // BR-16
for (const g of [bot, pat]) {
  for (const t of ['19.1', '`whsec_', 'Comments', 'Confidential comments', 'SSL verification', 'polling',
    '`api`', '`write_repository`', '`https://`', 'connect-gitlab.md']) expect(g).toContain(t); // BR-27, BR-29
  expect(g).toMatch(/internal note[^\n]*visible to everyone/i); // BR-28
  expect(g).toMatch(/publicly reachable/i);
  for (const t of [/scope/i, /expired/i, /wrong (token )?type/i]) expect(g).toMatch(t); // BR-30
}
expect(bot).toMatch(/service account/i); // BR-26, BR-60
for (const t of [/project access token/i, /group access token/i, /Premium|Ultimate|Free/, /Developer/, /Maintainer/, /runs (refuse|cannot use)/i]) expect(bot).toMatch(t);
expect(pat).toMatch(/Free|Premium|Ultimate/);
expect(pat).toMatch(/personal[_ ]access[_ ]tokens/i);
expect(bot).not.toContain('Edit profile'); // BR-46
expect(pat).not.toMatch(/project access token|Developer role/i);
```

- [x] **Step 2:** `pnpm --filter @agentdesk/plugin-gitlab-scm exec vitest run test/contract.test.ts -t "guide|help|contract"`; expected FAIL.
- [x] **Step 3: Write both guides** from the official GitLab docs: the plan needed for service account, project and group tokens (bot) and for personal tokens (pat); who can create each; the page for each token type and for the webhook signing token; webhook secret is generated in GitLab; runbook link for self-hosted `https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/connect-gitlab.md`.
- [x] **Step 4: Manifest:** `'2.21.0'`, `guide` per method, append the group-token sentence to the bot token `help`.
- [x] **Step 5:** Run Step 2's command, `test/connect.test.ts -t "contract"` (name the case holding the pin) and `test/manifest.test.ts -t "help"`. Expected: PASS.
- [x] **Step 6:** Commit `feat(gitlab-scm): add connection guides`.

---

### Task 5: Jira and Trello guides

**Depends on:** Task 2

**Files:**

- Create: `plugins/jira-tracker/docs/user-guides/connect-jira.md`
- Modify: `plugins/jira-tracker/src/manifest.ts`
- Test: `plugins/jira-tracker/test/contract.test.ts`
- Create: `plugins/trello-tracker/docs/user-guides/connect-trello.md`
- Modify: `plugins/trello-tracker/src/manifest.ts`
- Test: `plugins/trello-tracker/test/contract.test.ts`

**Interfaces:**

- Consumes: `guide`, `guideProblems` (Task 2).
- Produces: the one method of each provider with `guide`.

- [x] **Step 1: Failing tests** (Jira pin `2.9.0` to `2.21.0`):

```ts
// Jira
expect(jira).toMatch(/board only/i); // BR-31
expect(jira).toContain('Atlassian Cloud only');
for (const t of [/does not say which/i, /CAPTCHA/, /path/i]) expect(jira).toMatch(t); // BR-32
for (const t of ['id.atlassian.com', 'address bar', '.atlassian.net', '`read:jira-work`', '`read:jira-user`',
  '`write:jira-work`', 'Administer Jira', 'Comment created', 'Configure webhook', 'Generate']) expect(jira).toContain(t); // BR-61, BR-64
// Trello
expect(trello).toMatch(/board only/i); // BR-33
for (const t of ["doesn't use Power-up capabilities", 'trello.com/apps/admin', 'API key', 'Allowed origins',
  '`<PUBLIC_ORIGIN>`', 'Create token on Trello', 'Create webhook']) expect(trello).toContain(t); // BR-34, BR-62, BR-64
for (const t of [/secret[^\n]*token/i, /closed|not shared/i, /not reachable|cannot reach/i]) expect(trello).toMatch(t); // BR-35
```

- [x] **Step 2:** Run `vitest run test/contract.test.ts -t "guide|contract|2\."` in `@agentdesk/plugin-jira-tracker` and `@agentdesk/plugin-trello-tracker`; expected FAIL.
- [x] **Step 3: Write both guides** from the official Atlassian and Trello docs, with the issue's field tables and "Must explain" points (dedicated bot account recommended; Jira tokens expire in 1 to 365 days; Trello tokens have read and write access and no expiry; a code host is still needed; Jira needs browse and comment rights, "Browse users and groups" for mapping, optional JQL `project = <KEY>` in backticks).
- [x] **Step 4: Manifests:** `'2.21.0'` and `guide`.
- [x] **Step 5:** Run Step 2's commands. Expected: PASS.
- [x] **Step 6:** Commit `feat(jira-tracker): add Jira and Trello guides`.

---

### Task 6: Five sign-in guides

**Depends on:** Task 2

**Files:**

- Create: `plugins/github-login/docs/user-guides/sign-in-github.md`
- Modify: `plugins/github-login/src/login.ts`
- Test: `plugins/github-login/test/contract.test.ts`
- Create: `plugins/gitlab-login/docs/user-guides/sign-in-gitlab.md`
- Modify: `plugins/gitlab-login/src/login.ts`
- Test: `plugins/gitlab-login/test/contract.test.ts`
- Create: `plugins/google-login/docs/user-guides/sign-in-google.md`
- Modify: `plugins/google-login/src/manifest.ts`
- Create: `plugins/google-login/test/contract.test.ts`
- Create: `plugins/keycloak-login/docs/user-guides/sign-in-keycloak.md`
- Modify: `plugins/keycloak-login/src/manifest.ts`
- Create: `plugins/keycloak-login/test/contract.test.ts`
- Create: `plugins/oidc-login/docs/user-guides/sign-in-oidc.md`
- Modify: `plugins/oidc-login/src/manifest.ts`
- Create: `plugins/oidc-login/test/contract.test.ts`

**Interfaces:**

- Consumes: `LoginManifest.guide`, `guideProblems` (Task 2).
- Produces: each login manifest with `guide`; redirect URL written in each as `` `<PUBLIC_ORIGIN>/auth/callback/<slug>` ``.

- [x] **Step 1: Failing tests**, one file per plugin (each guide case; `valuesByGuide` from `manifest.fields`):

```ts
expect(guide).toContain('`<PUBLIC_ORIGIN>/auth/callback/<slug>`');
expect(guide).toMatch(/verified email/i); // BR-37
expect(guide).toMatch(/invit/i);
expect(guide).toMatch(/last enabled/i);
// github: BR-36, BR-63
for (const t of ['OAuth App', 'not the', 'github.com/settings', '`read:user`', '`user:email`', '/api/connections/github/callback']) expect(guide).toContain(t);
// gitlab
for (const t of ['Applications', 'Confidential', '`read_user`']) expect(guide).toContain(t);
// google
for (const t of ['OAuth client', 'Web application', '`openid`', '`email`', '`profile`']) expect(guide).toContain(t);
// keycloak
for (const t of ['Client authentication', 'Standard flow', '/realms', 'Credentials', '`https`']) expect(guide).toContain(t);
// oidc
for (const t of ['.well-known/openid-configuration', 'authorization code', '`openid`', '`https`']) expect(guide).toContain(t);
```

- [x] **Step 2:** For each of the five packages, `pnpm --filter @agentdesk/plugin-<id>-login exec vitest run test/contract.test.ts -t "guide"`; expected FAIL.
- [x] **Step 3: Write the five guides** from each provider's official docs: the console path for every field (BR-63), scopes (Agent Desk requests them), the slug is part of the redirect URL, the last enabled method cannot be removed. Sign-in needs no webhook or polling.
- [x] **Step 4: Manifests:** add `guide`.
- [x] **Step 5:** Run Step 2's commands. Expected: PASS.
- [x] **Step 6:** Commit `feat(github-login): add sign-in guides for the login plugins`.

---

### Task 7: Claude Code guides

**Depends on:** Task 2

**Files:**

- Create: `plugins/claude-agent/docs/user-guides/connect-claude-code-subscription.md`
- Create: `plugins/claude-agent/docs/user-guides/connect-claude-code-api-key.md`
- Modify: `plugins/claude-agent/src/manifest.ts`
- Test: `plugins/claude-agent/test/contract.test.ts`

**Interfaces:**

- Consumes: `credentialTypes[].guide`, `guideProblems` (Task 2).
- Produces: `oauth_token` and `api_key` each with `guide`.

- [x] **Step 1: Failing tests** (`sub`, `key` guides; `valuesByGuide` from `valueLabel`):

```ts
for (const g of [sub, key]) {
  expect(g).toMatch(/optional[^\n]*`https`|`https`[^\n]*optional/i); // BR-38
  expect(g).toMatch(/never shown again/i); // BR-41
  expect(g).toMatch(/bill/i); // BR-42
}
for (const t of ['`claude setup-token`', 'one year', 'Pro', 'Max', 'Team', 'Enterprise', 'shown once']) expect(sub).toContain(t); // BR-57
expect(sub).toMatch(/install or update Claude Code/i);
expect(key).toContain('Anthropic Console'); // BR-58
expect(sub).not.toContain('Anthropic Console'); // BR-46
expect(key).not.toContain('claude setup-token');
```

- [x] **Step 2:** `pnpm --filter @agentdesk/plugin-claude-agent exec vitest run test/contract.test.ts -t "guide"`; expected FAIL.
- [x] **Step 3: Write both guides** from the official Anthropic docs (each only its own credential; approve in the browser, token is not saved).
- [x] **Step 4:** Add `guide` to both credential types. Run Step 2; expected PASS. Commit `feat(claude-agent): add credential guides`.

---

### Task 8: Codex guides

**Depends on:** Task 2

**Files:**

- Create: `plugins/codex-agent/docs/user-guides/connect-codex-sign-in-file.md`
- Create: `plugins/codex-agent/docs/user-guides/connect-codex-api-key.md`
- Modify: `plugins/codex-agent/src/manifest.ts`
- Test: `plugins/codex-agent/test/contract.test.ts`

**Interfaces:**

- Consumes: `credentialTypes[].guide`, `guideProblems` (Task 2).
- Produces: `auth_json` and `api_key` each with `guide`.

- [x] **Step 1: Failing tests** (`file`, `key`):

```ts
const keyOnly = BUILTIN_MODELS.filter((m) => m.label.includes('(API key only)')).map((m) => m.id);
for (const g of [file, key]) {
  for (const id of keyOnly) expect(g).toContain(id); // BR-39
  expect(g).toMatch(/never shown again/i);
  expect(g).toMatch(/bill/i);
}
for (const t of [
  'npm install -g @openai/codex', // BR-48
  `mkdir -p ~/.codex-agentdesk && CODEX_HOME=~/.codex-agentdesk codex -c 'cli_auth_credentials_store="file"' login`,
  '$env:CODEX_HOME', '--device-auth', 'device code',
  '~/.codex-agentdesk/auth.json', '%USERPROFILE%\\.codex-agentdesk\\auth.json', // BR-49
  'CODEX_HOME=~/.codex-agentdesk codex login status', // BR-50
  'refresh_token', // BR-51
]) expect(file).toContain(t);
expect(file).toMatch(/runs fail at start/i);
expect(file).toMatch(/cat ~\/\.codex-agentdesk\/auth\.json/);
expect(file).toMatch(/do not (use or )?copy|anywhere else/i); // BR-52
expect(file).not.toMatch(/config\.toml|codex logout/);
expect(key).toContain('platform.openai.com/api-keys'); // BR-58
expect(key).not.toMatch(/auth\.json|CODEX_HOME/); // BR-46
expect(file).not.toContain('platform.openai.com/api-keys');
```

- [x] **Step 2:** `pnpm --filter @agentdesk/plugin-codex-agent exec vitest run test/contract.test.ts -t "guide"`; expected FAIL.
- [x] **Step 3: Write both guides** from the official Codex docs: the BR-48 command with its PowerShell form, a command per OS to show the file, do not paste the one in `.codex`, paste the whole file, a file from an API-key sign-in does not work.
- [x] **Step 4:** Add `guide`. Run Step 2; expected PASS. Commit `feat(codex-agent): add credential guides`.

---

### Task 9: OpenCode guides

**Depends on:** Task 2

**Files:**

- Create: `plugins/opencode-agent/docs/user-guides/connect-opencode-credentials-file.md`
- Create: `plugins/opencode-agent/docs/user-guides/connect-opencode-api-key.md`
- Create: `plugins/opencode-agent/docs/user-guides/connect-opencode-free.md`
- Modify: `plugins/opencode-agent/src/manifest.ts`
- Test: `plugins/opencode-agent/test/contract.test.ts`

**Interfaces:**

- Consumes: `credentialTypes[].guide`, `noCredentialGuide`, `guideProblems` (Task 2).
- Produces: `auth_json`, `api_key` with `guide`; `capabilities.noCredentialGuide`.

- [x] **Step 1: Failing tests** (`file`, `endpoint`, `free`; the all-guides case includes `noCredentialGuide`; `valuesByGuide` also lists `API address` for `endpoint`):

```ts
for (const t of [
  'curl -fsSL https://opencode.ai/v2/install | bash', 'npm install -g @opencode/cli', 'zip', '`opencode-ai`', // BR-53
  'XDG_DATA_HOME=~/.opencode-agentdesk', '$env:XDG_DATA_HOME', 'opencode auth login --standalone openai', // BR-54
  'Codex browser (legacy)', 'Codex device code (legacy)', 'Sign in with ChatGPT', '--method key',
  'XDG_DATA_HOME=~/.opencode-agentdesk opencode auth export --standalone openai > credentials.json', // BR-55
  'XDG_DATA_HOME=~/.opencode-agentdesk opencode auth list --standalone', '`[]`', 'auth.json', // BR-56
  'OpenAI', 'Anthropic', 'OpenRouter', 'ChatGPT', 'platform.openai.com/api-keys', // BR-40, BR-58
]) expect(file).toContain(t);
for (const t of [/one active/i, /delete/i, /unknown command/i, /anywhere else/i]) expect(file).toMatch(t); // BR-52
for (const t of ['OpenAI-compatible', 'chat completions', '`https`', 'operator', 'model id']) expect(endpoint).toContain(t); // BR-40, BR-58
for (const g of [file, endpoint]) expect(g).toMatch(/never shown again/i); // BR-41
for (const g of [file, endpoint, free]) expect(g).toMatch(/bill|free/i); // BR-42
expect(free).toMatch(/without signing in/i); // BR-45
expect(free).toMatch(/(select|pick)[^\n]*(choice|type)[^\n]*guide/i);
expect(file).not.toContain('chat completions'); // BR-46
for (const g of [endpoint, free]) expect(g).not.toContain('auth export');
```

- [x] **Step 2:** `pnpm --filter @agentdesk/plugin-opencode-agent exec vitest run test/contract.test.ts -t "guide"`; expected FAIL.
- [x] **Step 3: Write the three guides** from the official OpenCode, Anthropic Console, OpenAI and OpenRouter docs. Every file-guide command carries the folder and `--standalone`; keys use `... opencode auth login --standalone <openai|anthropic|openrouter> --method key` in backticks; export without a provider name for several; paste the whole file (starts with `[`); there is no auth.json to copy. Check `XDG_DATA_HOME` on Windows.
- [x] **Step 4:** Add the guides to the manifest. Run Step 2; expected PASS. Commit `feat(opencode-agent): add credential guides`.

---

### Task 10: GuideLink and GuideDialog tests and the provider-agnostic guard

**Depends on:** Task 1

**Files:**

- Create: `apps/web/src/components/GuideLink.test.tsx`
- Create: `apps/web/src/components/GuideDialog.test.tsx`
- Modify: `apps/web/src/provider-agnostic.test.ts`

**Interfaces:**

- Consumes: `GuideLink`, `GuideDialog`, `GuideMarkdownModule` (Task 1). Use `findBy*` for the lazy body.

- [x] **Step 1: Write the cases.**
  - GuideLink: `shows the line and calls onOpen` (name "Acme": "Not sure what to set up at Acme?", button "Read the setup guide").
  - GuideDialog: `titles the dialog with and without a choice`; `renders headings from h3, a list, a table and code with no raw marks` (BR-3); `opens https links in a new tab with noopener` (BR-15); `runs no raw HTML and no javascript: link and fetches no image` (guide `<script>x</script> <img src=x onerror=alert(1)> [a](javascript:alert(1)) ![alt](https://x.test/a.png)`: no `script`, `img` or `javascript:` href); `shows a loading status`; `shows an error with Try again and loads on retry` (`load` rejects once then resolves; BR-18); `shows only the guide text it is given` (BR-12); `labels the scroll region Guide and puts it first in tab order`.
  - Guard: add `'GuideDialog'` to `COMPONENTS` and `'components/GuideDialog.tsx'` to the expected list.
- [x] **Step 2:** Run each file with `-t` naming these cases. They test promoted code: a failure is a bug to report in that component, not a reason to weaken the case. Expected: PASS.
- [x] **Step 3:** Commit `test(web): cover the guide link and dialog`.

---

### Task 11: Connect pane and login forms on real data

**Depends on:** Task 1, Task 2

**Files:**

- Modify: `apps/web/src/components/ConnectPane.tsx`
- Test: `apps/web/src/components/ConnectPane.test.tsx`
- Modify: `apps/web/src/components/ConnectPane.stories.tsx`
- Modify: `apps/web/src/components/LoginMethodDialog.tsx`
- Create: `apps/web/src/components/LoginMethodDialog.test.tsx`
- Modify: `apps/web/src/components/LoginMethodDialog.stories.tsx`
- Modify: `apps/web/src/components/AgentPane.stories.tsx`
- Modify: `apps/web/src/screens/setup.stories.tsx`
- Modify: `apps/web/src/features/platform/loginMethodViews.ts`
- Modify: `apps/web/src/features/platform/loginMethods.ts`
- Modify: `apps/web/src/mocks/dto/providers.ts`
- Modify: `apps/web/src/mocks/dto/plugins.ts`
- Modify: `apps/web/src/mocks/dto/loginMethods.ts`
- Modify: `apps/web/src/mocks/guides.ts`
- Modify: `apps/web/src/mocks/agent.ts`
- Modify: `apps/web/src/mocks/index.ts`

**Interfaces:**

- Consumes: contract fields (Task 2); promoted components (Task 1).
- Produces: `LoginPluginView.guide?: string`, carried by `toLoginPluginView`. MSW fixtures: every connect method, credential type, OpenCode `noCredentialGuide` and login plugin has a distinct guide; GitHub `app` has `callback` with value `${MOCK_PUBLIC_ORIGIN}/api/connections/github/callback`. `'@/mocks'` still exports the Task 1 names.

- [x] **Step 1: Failing test for the bug** in `ConnectPane.test.tsx`: `GitHub App shows the connections callback URL with Copy`. Confirm it fails against the pre-feature pane (`git show 3477da13:apps/web/src/components/ConnectPane.tsx` swapped in temporarily, then restored).
- [x] **Step 2: ConnectPane cases:** `shows the guide line for the selected method on choose and fields` and `the radio changes which guide opens` (BR-1, BR-43); `reconnect opens the saved method's guide` (BR-2); `the token method shows no callback URL`, `the callback stays when Client ID is typed` (BR-5); `Close and Escape keep the pane and typed secrets` (BR-4); `typed values are not in the guide` (BR-12); `a method with no guide has no line and never a sibling's` (BR-11); `the picker and waiting steps show no guide line`.
- [x] **Step 3: LoginMethodDialog cases:** `shows the guide line on the fields step only` (add, edit, embedded; BR-7, BR-9); `changing the method changes the guide`; `the guide redirect URL follows the typed slug, the method id when empty and the saved URL on edit` (BR-8); `a slug holding $& is shown literally`; `Escape closes only the guide and keeps typed values` (BR-4); `typed secrets are not in the guide` (BR-12); `no guide, no line` (BR-11); `toLoginPluginView carries guide`.
- [x] **Step 4:** Run the new cases; expected FAIL at least on `toLoginPluginView carries guide`.
- [x] **Step 5: Implement.** Add `guide` to `LoginPluginView` and copy it in `toLoginPluginView` only when present. Replace the local types with the contract ones (AGENTS.md rule 1): delete `GuidedConnectMethod`, `GuidedProviderDto`, `GuidedLoginPluginView` and use `ProviderDto`, `LoginPluginView`. Add short distinct guide strings to the three DTO fixture files (do not import `mocks/guides.ts` from `mocks/dto`: it imports them). The GitHub `app` fixture guide holds a `##` heading, a list, a table, a code block, a code span and one `https` link; the GitHub login guide holds an `https` link; every login guide holds `` `${MOCK_PUBLIC_ORIGIN}/auth/callback/<slug>` ``.
- [x] **Step 6: Keep "no guide" stories honest:** the four `NoGuide` / `Setup2AgentNoGuide` stories now strip `guide` and `noCredentialGuide` from their data.
- [x] **Step 7: Draft text must not ship.** `mocks/agent.ts` imports `guides.ts`, which app code may bundle. Run `pnpm --filter @agentdesk/web build && grep -r "to be checked" apps/web/dist`. If it prints anything, move `agentKindViewsGuided` into `mocks/guides.ts`, keep it exported from `'@/mocks'`, fix its story imports, and rebuild. Expected: no output.
- [x] **Step 8:** Run Steps 2 and 3 cases and `pnpm typecheck`. Expected: PASS. Commit `feat(web): show setup guides on connection and login forms`.

---

### Task 12: Agent pane and project setup guide tests

**Depends on:** Task 1, Task 2

**Files:**

- Test: `apps/web/src/components/AgentPane.test.tsx`
- Test: `apps/web/src/screens/setup.test.tsx`
- Modify: `apps/web/src/app/routes/o.$org.projects.new.$step.tsx` (only if the `kindViewsOf` case fails)

**Interfaces:**

- Consumes: `agentKindViewsGuided` from `'@/mocks'`, `agentKindViewsOf` from `'@/mocks/agent'`, the promoted `AgentPane` and `Setup2`. For "no guide" cases strip `guide` in the test; do not rely on a fixture lacking it.

- [x] **Step 1: AgentPane cases:** `opens the guide of the picked credential type, and back restores it` (BR-10, BR-44); `replace type switch changes the guide and Cancel restores the saved one`; `view opens the saved type's guide with the button enabled outside the fieldset` (BR-21); `OpenCode with nothing selected opens the no sign-in guide` (title "OpenCode setup guide: No sign-in", BR-45); `a saved OpenCode agent with no credential shows the no sign-in guide in edit and view`; `no line before a provider is picked or for a type with no guide` (BR-11); `Escape closes only the guide and keeps the typed credential` (BR-4, BR-12).
- [x] **Step 2: Setup cases:** `agent step shows the guide line under Credential type and follows the type` (BR-10, BR-44, BR-45); `guide button stays enabled when agents cannot be changed`; `agentKindViewsOf carries guide and noCredentialGuide` (pass an `AgentPluginDto` with both set; assert both on the view).
- [x] **Step 3:** Run both files with `-t` naming these cases. A failure in the promoted code is fixed in the component and reported. Expected: PASS, and no route edit is needed (`agentKindViewsOf` spreads capabilities).
- [x] **Step 4:** Commit `test(web): cover agent guides`.

---

### Task 13: Mock e2e

**Depends on:** Task 11

**Files:**

- Create: `apps/web/e2e/mock/user-guides.spec.ts`
- Modify: `apps/web/e2e/mock/setup-agent.spec.ts`

**Interfaces:**

- Consumes: the MSW fixtures of Task 11; `answerJson`, `answerRequest` from `apps/web/e2e/mock/mock.ts` (replace a response; `page.route` does not see MSW requests).

- [ ] **Step 1: `user-guides.spec.ts`**, one `test` per case with the TC id in its title, grouped by screen, with Given/Steps/Expected exactly as the spec's tables:
  - Connections: TC-1.1 to 1.7 (BR-1), 2.1 to 2.4 (BR-2), 3.1 to 3.4 (BR-3), 4.1, 4.2 (BR-4), 5.1 to 5.5 (BR-5; grant clipboard permissions for 5.3), 11.1, 11.6 (BR-11), 12.1 (BR-12), 15.1 (BR-15), 43.1 to 43.4 (BR-43).
  - Login methods and first run: TC-4.3, 7.1 to 7.8 (BR-7), 8.1 to 8.4 (BR-8), 9.1, 9.2 (BR-9; `first-run` scenario and `MOCK_SETUP_CODE`), 11.3, 12.3, 15.2.
  - Agent pane: TC-4.4, 10.1 to 10.10, 10.12 (BR-10), 11.2, 11.5, 12.2, 21.1 to 21.3 (BR-21; access answer as in `desk-access.spec.ts`), 44.1 to 44.4 (BR-44), 45.1, 45.3, 45.4 (BR-45).
  - No-guide and partial-guide cases replace the catalog response with a fixture copy that drops the field.
  - TC-15: assert `href`, `target="_blank"` and `rel` containing `noopener`; never follow.
- [ ] **Step 2: `setup-agent.spec.ts`:** add TC-10.11, 11.4, 12.4, 44.5, 45.2 using its `startWizard` helper.
- [ ] **Step 3:** `pnpm --filter @agentdesk/web exec vite build --mode mock`, then `pnpm --filter @agentdesk/web exec playwright test e2e/mock/user-guides.spec.ts -g "TC-"` and `... e2e/mock/setup-agent.spec.ts -g "TC-10.11|TC-11.4|TC-12.4|TC-44.5|TC-45.2"`. Expected: all PASS.
- [ ] **Step 4:** Commit `test(web): e2e for user guides`.

---

### Task 14: Prove the real path (API integration and local e2e)

**Depends on:** Task 2, Task 3, Task 5, Task 6, Task 7, Task 8, Task 9, Task 11

**Files:**

- Test: `apps/api/test/providers.int.test.ts`
- Create: `apps/web/e2e/local/user-guides.spec.ts`
- Modify: `docs/runbooks/tests-and-e2e.md`

**Interfaces:**

- Consumes: the real plugin guides and catalog responses; `connectCallbackUrl` (Task 2).

- [ ] **Step 1: Integration cases:** `every installed method's guide arrives with the origin filled` (`/api/providers`: GitHub `app`, `token`, Trello; no `<PUBLIC_ORIGIN>`); `available-plugins and login-plugins carry filled guides` (each agent credential type, OpenCode `noCredentialGuide`, each login plugin; `<slug>` still present in login guides); `GitHub App callback equals the redirect_uri of the connect start` (spy the GitHub runtime's `connect.startConnect`, request the `app` method, assert its `redirectUri === callback.value`). No new access tests: the spec relies on the existing ones.
- [ ] **Step 2:** `pnpm --filter @agentdesk/api exec vitest run test/providers.int.test.ts -t "guide|callback"`. Expected: PASS.
- [ ] **Step 3: Local spec:** TC-5.6, 6.1, 6.2 (skip unless `E2E_GITHUB_PLUGIN=1`; with it set they fail instead of skipping; never submit to GitHub), 6.3 to 6.5, 10.13, 10.14, following `plugin-removed.spec.ts` for the env switch and `helpers.ts` for sign-in.
- [ ] **Step 4: Runbook §3a:** the stack needs `PROVIDER_PLUGINS=github-code,github-board` plus the `.env.example` list; the command with `E2E_GITHUB_PLUGIN=1`; CI does not run these cases.
- [ ] **Step 5:** With the stack restarted on that list: `E2E_GITHUB_PLUGIN=1 pnpm --filter @agentdesk/web exec playwright test e2e/local/user-guides.spec.ts -g "TC-"`. Expected: PASS. If no stack can start, say so in the PR and list the cases as not run.
- [ ] **Step 6:** Commit `test(api): prove guides served by the real API`.

---

### Task 15: Index, CI classification, runbooks and ADRs

**Depends on:** Task 2, Task 3, Task 4, Task 5, Task 6, Task 7, Task 8, Task 9, Task 11

**Files:**

- Create: `docs/user-guides/README.md`
- Create: `scripts/user-guides-index.test.ts`
- Modify: `scripts/ci-changes.ts`
- Modify: `scripts/ci-changes.test.ts`
- Modify: `docs/runbooks/connect-github-app-local.md`
- Modify: `docs/runbooks/connect-gitlab.md`
- Modify: `docs/runbooks/connect-jira.md`
- Modify: `docs/runbooks/connect-trello.md`
- Modify: `docs/runbooks/platform-setup.md`
- Modify: `docs/adr/0101-web-app.md`
- Modify: `docs/adr/0103-identity-sign-in-and-orgs.md`
- Modify: `docs/adr/0105-provider-plugins-and-connections.md`

- [ ] **Step 1: Failing tests.** `user-guides-index.test.ts`: `every index link resolves` (each relative link target in the README exists) and `every plugin guide is listed` (each file of `plugins/*/docs/user-guides/*.md`, found by reading the folders, no fixed number). `ci-changes.test.ts`:

```ts
it('runs the code gates for plugin guides and the guide index', () => {
  expect(needsCodeGates(['plugins/github-scm/docs/user-guides/connect-github-app.md'])).toBe(true);
  expect(needsCodeGates(['docs/user-guides/README.md'])).toBe(true);
  expect(needsCodeGates(['docs/runbooks/README.md'])).toBe(false);
});
```

- [ ] **Step 2:** `pnpm exec vitest run --root scripts user-guides-index.test.ts ci-changes.test.ts -t "index|plugin guide"`; expected FAIL.
- [ ] **Step 3:** In `isDocsOnly`, return false for `plugins/*/docs/**.md` and `docs/user-guides/**`. Write the index: a table "I want to connect X | Who does it | Guide" with all 18 guides.
- [ ] **Step 4: Runbooks:** add the `/api/connections/github/callback` row to the URL table in `connect-github-app-local.md`; add one guide link to each of the five runbooks. Keep the other content.
- [ ] **Step 5: ADRs:** rewrite the rules in place and update `Last verified` after checking the code: 0101 (the guide dialog renders with Streamdown, sanitised), 0103 (login manifest `guide`), 0105 (method guides, `callback`, origin filled by the server, contract 2.21.0; agent guides too). No link to the spec or plan.
- [ ] **Step 6:** Run Step 2; expected PASS. Commit `docs: add the user guide index and update ADRs`.
- [ ] **Step 7: PR notes:** `review:sensitive`; access tests of the five changed responses relied on, not added; each guide's official links and checked date; differences from the issue's provider facts; `## Coverage exceptions` only if justified. If the PR is far over 5,000 lines, split as the spec says (schema, UI and callback first; guides second).
