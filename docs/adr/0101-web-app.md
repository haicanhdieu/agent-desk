# 0101. Web app

- Status: Accepted
- Last verified: the Markdown renderers (the guide dialog) and the provider names guard on 2026-12-29 against 0b53578c; 2026-12-28 against ccd14a92 plus the legacy `?tab` redirects; only the legacy address in the provider names rule re-checked (earlier: 2026-12-27 against 22a7e67a plus the Markdown in typed messages change)
- Replaces: ADR-0003, ADR-0028 (UI side), ADR-0054 (web stays provider-agnostic)

## Scope

The SPA in `apps/web`: routing, org pinning, serving, the shell, layers, lists and rendering of untrusted text. Coding detail is in `docs/conventions/frontend.md`. The API contract is in [0100](0100-system-architecture-and-layering.md), authorization in [0104](0104-access-control-rbac.md), live views in [0110](0110-live-view-terminal-sse-transcript.md).

## Decision

### Stack and routing

- A Vite single-page app with React, TanStack Router file routes and TanStack Query. No server rendering. `apps/web/vite.config.ts`, `apps/web/src/app/router.tsx`
- Org pages live under `/o/$org/…` and project pages under `/o/$org/p/$project/…`. `$org` is the org slug, `$project` the project id, `$run` the per-project run number. `apps/web/src/app/routes`
- Outside `/o/` are only `/`, `sign-in`, `projects`, `orgs/new` (redirects), `invitations`, `profile`, `provider-return` and the `platform` area. `apps/web/src/app/routes`
- Search params MUST be declared with a Zod `validateSearch` that falls back to defaults on bad input. They are plain strings, not JSON. `apps/web/src/app/searchParams.ts`
- Without a session every page but sign-in redirects to it. A `redirect` param keeps only a same-origin relative path. `apps/web/src/app/routes/__root.tsx`, `apps/web/src/app/routes/sign-in.tsx`

### Org pinning

- The `/o/$org` layout `beforeLoad` resolves the slug among the user's orgs (unknown is not found), makes that org the session's active org, and drops the previous org's cache. A preload never switches the org. `apps/web/src/app/routes/o.$org.tsx`, `apps/web/src/features/auth/session.ts`
- Every API request from an org page carries the URL org's id in `x-org-id`; SSE and terminal URLs carry it as `orgId`. On 409 `org-mismatch` the tab re-activates its URL org and reloads. `apps/web/src/features/api.ts`, `apps/web/src/features/auth/orgResync.ts`
- App code MUST use the client from `@/features/api`, not the contracts default (lint rule). `apps/web/eslint.config.js`
- Org data query keys start with `['org', slug]`. `apps/web/src/features/access/keys.ts`
- Route guards and `useCan` only decide what is shown, and fail closed. The API is the authority. `apps/web/src/features/access/guards.ts`

### Serving

- The image serves the built files from unprivileged nginx on port 8080. Unknown paths fall back to `index.html`, hashed assets are cached for a year, `index.html` is revalidated. `apps/web/nginx.conf`, `apps/web/Dockerfile`
- Every nginx location sends a strict `Content-Security-Policy` (same-origin scripts and connections, Google Fonts for styles and fonts, `frame-ancestors 'none'`) and `X-Frame-Options: DENY`, plus `X-Content-Type-Options: nosniff`. `apps/web/nginx.conf`, `apps/web/test/nginx-headers.test.ts`
- The app calls `/api` and `/auth` on its own origin. nginx does not proxy them: whatever sits in front MUST route them to the api. That routing is not in this repo and is not verified. Vite proxies them in development. `apps/web/vite.config.ts`

### Shell

- One shell host draws the top bar, side menu and drawer, and alone sets `document.title`. `apps/web/src/app/shell/ShellHost.tsx`
- A route declares its chrome in `staticData.chrome`; a page reports not found, forbidden, error, loading or suspended through `useReportPageState`. Pages MUST NOT draw their own shell or set the title. `apps/web/src/features/chrome/routeChrome.ts`, `apps/web/src/components/shellContext.ts`

### Layers

- `ds/` (primitives), `components/` (composites) and `screens/` (whole pages) are presentational. They MUST NOT import the router, TanStack Query or TanStack Form. `apps/web/src/ds`, `apps/web/src/components`, `apps/web/src/screens`
- They do import types, constants and schemas from `@agentdesk/contracts`, and pure helpers from `features/`. `apps/web/src/components/RuleForm.tsx`, `apps/web/src/components/ConnectPane.tsx`
- Screens link through `AppLink`; the app plugs the router link in with `LinkProvider`. `apps/web/src/ds/Link.tsx`, `apps/web/src/app/RouterLink.tsx`
- The route component reads data through `features/` and renders a screen with props and callbacks. `apps/web/src/app/routes`, `apps/web/src/features`
- Storybook is the UI source of truth. Use design tokens only; every shared component has a story; loading, empty and error states are required. `docs/conventions/frontend.md`, `apps/web/src/ds/tokens.css`
- Heavy route code (terminal, skill preview) is loaded lazily. `apps/web/src/app/routes/o.$org.p.$project.runs.$run.tsx`, `apps/web/src/components/SkillPreviewPane.tsx`

### Lists

- A paged list shows the shared `Pagination`, keeps the page in `?page=N` (page 1 omitted), takes its size from the browser preference (20, 50 or 100), and moves a page past the end back to the last one. A reader needing the whole set asks for page 1 with `pageSize=100`. `apps/web/src/app/pagination.ts`, `apps/web/src/components/Pagination.tsx`

### Untrusted text

- Repo, ticket and agent text is untrusted. Markdown is rendered only with Streamdown's sanitizing pipeline; MUST NOT use `dangerouslySetInnerHTML`. `apps/web/src/components/SkillPreview.tsx`, `apps/web/src/components/TranscriptThread.tsx`, `apps/web/src/components/markdownParts.tsx`
- A plugin's setup guide ([0105](0105-provider-plugins-and-connections.md), [0103](0103-identity-sign-in-and-orgs.md)) opens in a dialog from its form. It is rendered with Streamdown's sanitizing pipeline and raw HTML skipped (`skipHtml`); the renderer is loaded lazily. `apps/web/src/components/GuideDialog.tsx`, `apps/web/src/components/markdownParts.tsx`
- In all three renderers, images are never fetched (alt text or URL is shown), unsafe link schemes are dropped, and links open in a new tab with `noopener noreferrer`. New renderers MUST do the same. `apps/web/src/components/SkillPreview.tsx`, `apps/web/src/components/TranscriptThread.tsx`, `apps/web/src/components/markdownParts.tsx`
- The skill preview also skips raw HTML (`skipHtml`). The transcript sanitizes raw HTML in the agent's text instead of skipping it, and in a person's messages and in subagents' tasks and reports shows as typed what Markdown would hide: tags, link definitions, footnotes, link titles, image addresses, link addresses other than lower-case `http(s):` and `mailto:`, character references, backslashes, a table with a row longer than its header, a code block with words after its language, and the indentation of a paragraph’s later lines. `apps/web/src/components/SkillPreview.tsx`, `apps/web/src/components/TranscriptThread.tsx`
- Mermaid is drawn only in the skill preview, with `securityLevel: 'strict'` and `img`, `style`, `src` and `srcset` forbidden. `apps/web/src/components/SkillPreview.tsx`

### Provider names

- New web code MUST NOT write a provider name, flow or wording. Show what `ProviderDto` and `WebhookConfigurationDto` carry and branch on that data, never on a provider id. A guard test covers the connection and webhook UI and the guide dialog. `apps/web/src/provider-agnostic.test.ts`

## Why

- Every page is behind sign-in and the api owns auth, so server rendering adds nothing.
- The org in the URL keeps deep links valid and stops two tabs from acting on the wrong org.
- Presentational folders without router or data hooks render in Storybook from fixtures.

## Consequences and known gaps

- The web still names providers outside the guarded files: GitHub sign-in and profile, provider logos, the legacy `?tab=github` redirect and related component names, and GitHub as the fallback ticket link label.
- Repository and issue links are built as `https://github.com/…` whatever the provider, so they are wrong for other code hosts. `apps/web/src/features/runs/map.ts`, `apps/web/src/screens/SetupReady.tsx`
- `docs/conventions/frontend.md` forbids contracts imports in presentational folders; the code has them and no lint rule checks the layers.
- The CSP allows `'unsafe-inline'` styles and sets `connect-src 'self'`, which assumes the API is on the web origin; it is not checked against the real proxy setup. `apps/web/nginx.conf`
- The provider-return page sends nothing: it removes the state and token from the address and says there is nothing to finish. `apps/web/src/features/providerReturn/useProviderReturn.ts`

## Related

[0100](0100-system-architecture-and-layering.md), [0103](0103-identity-sign-in-and-orgs.md), [0104](0104-access-control-rbac.md), [0105](0105-provider-plugins-and-connections.md), [0110](0110-live-view-terminal-sse-transcript.md), [0112](0112-skills-store-and-writes.md). Issues #146, #365, #469.
