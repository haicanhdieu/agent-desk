# Security rules

Agent Desk runs an AI agent with push access, driven by text that strangers can write, inside our cluster. These rules keep secrets out of storage and logs, keep run pods contained, and make every endpoint check who is asking.

**Applies to:** all code in `apps/*` and `packages/*`, the runner image and entrypoint, and anyone handling credentials or incidents.

Threat model and controls: Architecture PoC doc §7 (historical), [ADR-0104](../adr/0104-access-control-rbac.md), [ADR-0106](../adr/0106-ticket-intake-and-triggers.md), [ADR-0107](../adr/0107-run-sandbox-and-secrets.md), [ADR-0110](../adr/0110-live-view-terminal-sse-transcript.md). Related: [architecture.md](architecture.md), [backend.md](backend.md), [database.md](database.md), [frontend.md](frontend.md), [testing.md](testing.md), [code-review-checklist.md](code-review-checklist.md).

## 1. Secrets handling

Secrets in scope: agent credentials (Claude API key or OAuth token), workspace tokens (short-lived code-host tokens), the code-host App private key and client secret, webhook secrets, `BETTER_AUTH_SECRET`, database passwords, SOPS/age keys, tunnel credentials.

- **MUST** store secret values only in Kubernetes Secrets (written through `SecretStore`, or, for deployment config such as database passwords and `BETTER_AUTH_SECRET`, supplied to the api and worker as env from a Secret; code hosts' App keys are per connection, in the `SecretStore`). One accepted exception: the Codex and OpenCode CLIs keep their own login store under `$HOME` on the run volume (see section 4). _Why:_ Postgres is backed up, queried and shown in the UI; Secrets have RBAC and k3s encrypts them at rest (`--secrets-encryption`).
- **MUST** reference a secret by name in Postgres (`agents.credential_secret_name`, `org-{orgId}-agent-{agentId}`) plus non-secret metadata (`credential_type`, `credential_updated_at`, `credential_set_by`). The worker derives the Secret name from the ids rather than reading the column. _Why:_ the row is useful without being dangerous.
- **MUST NOT** put a secret value in: Postgres (any table, including `audit_log` and `run_events`), logs, Temporal workflow/activity inputs or results, SSE events, API responses, error messages or `problem+json` `detail`, ticket comments, Kubernetes labels/annotations, or a Job's literal `env`. _Why:_ each of those is readable by more people, or retained longer, than the secret should be.
- **MUST** deliver run secrets to the pod only through the per-run Secret `run-{runId}`: the repo URL (`REPO_CLONE_URL`, no credential in it), the agent credential and the board connection's variables as explicit `secretKeyRef` env vars, and the workspace token as a mounted file (key `workspace-token`; with the broker on it holds a placeholder), never as an env var. The runner's git credential helper answers only for https and the project's own code host (`AGENTDESK_GIT_HOST`). **MUST NOT** use `envFrom` for it. _Why:_ anyone with `get jobs` can read a Job's literal env, and a container's env cannot be rotated while the token must be ([ADR-0107](../adr/0107-run-sandbox-and-secrets.md)).
- **MUST** keep, with `RUN_CREDENTIAL_BROKER=on`, every credential a plugin declares as pod access (`podAccess`) out of the run pod: its real value goes only into the run's grant Secret in `BROKER_NAMESPACE` (written by the worker, read by the broker), and the run Secret and the pod hold a placeholder, the broker's address with the run's proxy key (as a `secretKeyRef` env, never a literal) and the run CA certificate. **MUST NOT** give the broker's service account more than `get` and `list` on Secrets in `BROKER_NAMESPACE` and read access to pods in the runs namespace: it never sees a code host App key or a login client secret. **MUST** write the grant before the Job exists, remove it when the run ends, and give it a new proxy key and CA each pod start. _Why:_ the grant is a copy of a secret in a second place, so it is held to the Secret rules and its life is the run's ([ADR-0107](../adr/0107-run-sandbox-and-secrets.md)).
- **MUST** treat a credential write as write-only: `PUT /api/agents/:id/credential` returns `{ updatedAt }` only, and no endpoint ever returns the value. The UI shows "set / not set" (FR-3).
- **MUST** read an agent credential in the API only to list the agent's models or check its connection, and send it only to that agent's own address (its custom `https` address, or the provider default) through the guarded transport (`guardedGetJson`: https only, no localhost or blocked IP ranges, connect-time address check, no redirects, 5 s and 1 MB limits). Changing the address drops the saved credential, and the same save carries a new one. _Why:_ a stored address plus a stored credential is an SSRF and credential-forwarding path otherwise ([ADR-0111](../adr/0111-agents-models-prompts-usage.md)).
- **MUST** strip secret-bearing keys from audited bodies (`redactBody` drops `value`, `token`, `secret`, `password`) and add any new secret field name to that list.
- **MUST** fetch secrets inside activities, not pass them through workflow history. _Why:_ Temporal persists inputs and results in its database and shows them in the UI.
- **MUST** keep a login method's client secret only in the `SecretStore` (`platform-login-<id>`), write-only through the platform routes, and put only field keys, never values, in its audit row ([ADR-0103](../adr/0103-identity-sign-in-and-orgs.md)). Sign-in is not configured through env.
- **MUST** guard first-run login setup by the setup code alone: store it only in the `SecretStore` (`platform-login-setup-code`), never log or return it, compare it in constant time, answer 404 once any login method exists and 403 (no hint) for a missing or wrong code, check it before validation, and delete it when the first method is created. _Why:_ the setup routes are public, and whoever creates the first method decides who can sign in ([ADR-0103](../adr/0103-identity-sign-in-and-orgs.md)). `apps/api/src/login-methods/setup-code.ts`
- **MUST NOT** commit real secrets. `.env` is gitignored; `.env.example` holds dev placeholders only; encrypted per-target secret files are planned, not built ([ADR 0113](../adr/0113-build-ci-and-deployment.md)).

```ts
// Good: pass the name, resolve inside the activity
await activities.createRunSecretAndJob({ orgId, runId });
// Bad: secret lands in Temporal history and its UI
await activities.createRunSecretAndJob({ orgId, runId, token, credential });
```

```ts
// Bad: the error message carries the token into logs and problem+json
throw new Error(`clone failed for ${cloneUrl}`);
// Good
throw new Error(`clone failed for run ${runId}`);
```

## 2. Redaction of run output

- **MUST** pass every stored or forwarded run text (pod log lines, final scrollback, `failure_reason`, finish-comment tail) through `redact(text, secrets)` from `packages/core/src/redact.ts`, with the run's workspace token and agent credential in `secrets`. _Why:_ the agent can print anything, including its own env.
- `redact` also masks known patterns (`x-access-token:…@`, `ghs_…`, `sk-ant-…`). **MUST** add a pattern when a new provider or credential format is introduced (in that provider's plugin manifest, `secretShapes`, which feeds `redact`).
- `redact` also masks the common encodings of each secret of at most 256 characters (case-changed, percent-encoded, hex, base64 and base64url, inside a longer base64 text too). A longer secret (a pasted key, a credentials file) is masked as written only. It does not catch a value split across output pieces or encoded any other way.
- **MUST** include every real value of the run's grant in `secrets` for `redact`. The broker also scrubs the response of each request it swapped (raw, Basic base64, percent-encoded and JSON-escaped forms, across chunks, headers included) back to the placeholder, so a host that echoes the credential does not hand it to the agent. It does not cover a form encoding that writes a space as `+`, a value the host changes, or a partial echo.
- **MUST** redact before the write, not on read. _Why:_ stored plaintext survives later bug fixes.
- **MUST** configure the logger (pino) with `redact` paths for `authorization`, `cookie`, `set-cookie`, the webhook signature header and any body field named like a secret.
- Redaction is a backstop, not a control. With the broker on, the workspace token and the board credentials of a plugin that declares `podAccess` (GitHub, GitLab, Jira and Trello here) are not in the pod at all: the agent holds placeholders and the broker adds the real value only on that plugin's allowed routes ([ADR-0107](../adr/0107-run-sandbox-and-secrets.md)). The agent API key or subscription token of a plugin that declares `podAccess` (Claude, Codex, OpenCode) is a placeholder too, and the broker adds the real value on the agent's allowed routes. An agent key or token that gets no pod access (a custom address that is not http(s)) stops the run start instead. A Codex or OpenCode sign-in file is rebuilt for the pod with placeholders and no refresh token, and the worker, not the pod, refreshes it. Known gaps: while its run lives the agent can still use every broker credential for the routes it allows, as the connection's account (an allowed route can also carry the agent's data out, and a partial or re-encoded echo is not scrubbed); with the broker off, the workspace token, board variables, runner secrets and the Codex and OpenCode login stores on the run volume are readable by the agent, and with it on the Exposed runner secrets still are (Gateway ones are placeholders; Setup only ones reach the setup script, whose written files the agent can read), while the login stores hold placeholders (a plugin without `podAccess` gives the pod no variables), so a successful injection can exfiltrate them. A connection that holds a personal token is accepted for runs and setup tests, so while the run lives the agent can act as the person who owns it on those routes. Mitigation now: a dedicated low-limit key per project, and a GitHub App connection rather than a personal token.
- Live terminal bytes are relayed, not stored, in the PoC; do not add storage of them without redaction.

## 3. Webhook verification

Route: `POST /webhooks/:provider/:orgId/:connectionId` (the deployment-wide `POST /webhooks/:provider` and its `HEAD` answer 404 unless dev routes are on, that is a fake plugin outside production; it verifies with no secret, so only the `fake` plugin passes it). Verification lives in the provider plugin's `webhook.verify` and `webhook.parse`.

- **MUST** verify the signature over the **raw request body bytes** (Fastify content parser with `parseAs: 'buffer'`, scoped to the route). _Why:_ re-serialized JSON does not match the signed bytes.
- **MUST** compare with a constant-time function, after checking lengths. _Why:_ `===` leaks the match length through timing.
- **MUST** verify before any side effect: no `inbound_events` row, no project lookup, no log of the body. Bad signature → 401 and nothing written.
- **MUST** dedupe on `(org_id, provider, delivery_id)` (per org, [ADR-0106](../adr/0106-ticket-intake-and-triggers.md)) and on `(project_id, trigger_comment_id)`. _Why:_ signatures do not prevent replay; dedupe does.
- **MUST** fail closed when the webhook secret is not configured for that provider/connection (reject, do not skip verification).
- **MUST** register the `fake` provider (and its `x-fake-signature` with `FAKE_WEBHOOK_SECRET=dev`) only when `NODE_ENV !== 'production'`; config validation rejects a fake plugin in `PROVIDER_PLUGINS` in production.

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';
function verify(raw: Buffer, header: string | undefined, secret: string): boolean {
  if (!header?.startsWith('sha256=')) return false;
  const expected = Buffer.from('sha256=' + createHmac('sha256', secret).update(raw).digest('hex'));
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
// Bad: if (header === 'sha256=' + digest) …
```

## 4. Run pod hardening invariants

These hold for every run pod on every target. The worker builds the Job (`buildRunJob`); the chart and conftest gate (P2, P5, **planned**) check the namespace.

- **MUST** set `automountServiceAccountToken: false`. _Why:_ the agent executes untrusted repo code; a token would be cluster access.
- **MUST** keep the run pod unable to reach the Kubernetes API and cluster-internal addresses: the worker keeps the NetworkPolicy `agentdesk-run-pods` (`packages/core/src/kube/network-policy.ts`), which denies all ingress and allows egress only to cluster DNS and public addresses, excepting `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `169.254.0.0/16`, loopback, reserved ranges and their IPv6 counterparts; production refuses `RUN_NETWORK_POLICY=off`. _Why:_ blocks Postgres, Temporal, the LAN, airi on the Mac mini, and cloud metadata.
- **MUST** run every container held by a None or Limited network profile (`setup`, `agent`, in a run or a setup test) locked: in its own user and network namespace whose only way out is the gateway sidecar, through the socket of its own profile on a volume that no other profile's container mounts, under the `Localhost` seccomp profile `agentdesk/room.json`, with the CA key and the policy mounted in the gateway only, no proxy key in a locked container (the Full container of a mixed pod holds it, as in a Full pod), and every request checked at the gateway. A lock that cannot be made ends the start; it **MUST NOT** fall back to an open pod. _Why:_ the code in the pod is hostile, so the limit cannot be a variable it can unset ([ADR-0107](../adr/0107-run-sandbox-and-secrets.md)).
- **MUST NOT** check out a change request whose head is in a fork in a run pod ([ADR-0107](../adr/0107-run-sandbox-and-secrets.md)). _Why:_ its repo config and scripts run with the project's credentials, and its author is outside the repository.
- **MUST** authenticate the api's and worker's Temporal connection (mTLS or an API key) in production, or say with `TEMPORAL_ALLOW_PLAINTEXT=true` that the network alone keeps others away. _Why:_ anyone who can call Temporal can read, signal and cancel every tenant's workflows.
- **MUST** mint every workspace token scoped to the project's single repo, with the minimum permissions, expiring in ≤ 1 hour, where the provider can (GitHub App installation tokens do; with the broker off, a connection that holds a stored personal token hands that token itself to the pod, so it is neither repo-scoped nor short-lived; a GitLab group access token is refused for run pods, and a per-run repo-scoped token is not built), and replace it in the running pod before it expires (the worker's refresh loop, at 75% of the token's remaining life). `timeout_seconds` is at most 604800 (7 days), so a run holds a sequence of ≤ 1 h tokens, never a longer one. _This supersedes the earlier "keep `timeout_seconds` ≤ 3300" rule ([ADR-0107](../adr/0107-run-sandbox-and-secrets.md))._
- **MUST** fence the credential broker twice: the NetworkPolicy `agentdesk-broker` admits its proxy port only from sandbox pods of the runs namespace (one peer holding both selectors), and the broker itself drops any connection whose source is not a live sandbox pod of that namespace before it reads a byte, then checks that the pod is the one run or setup test the grant names (407 otherwise). **MUST** keep the broker's route match the path guard: a credential is added only when the request's host, method and normalised path are in the grant and its slot holds exactly the placeholder, and a request with `Upgrade` is refused; a declared-host request no route covers is sent without a credential, its placeholders removed (the route match decides whether a credential is added, not whether a request may leave); a host the grant does not name gets a plain tunnel only after the blocked-range check, and upstream TLS is always verified. A host the grant does not name leaves the pod without the broker, held by the NetworkPolicy and by the pod proxy `images/runner/pod-proxy.mjs`, which **MUST** refuse every range the NetworkPolicy refuses, with IPv4 inside IPv6 judged by its IPv4 part. **MUST NOT** add a plain-HTTP upstream, a bypass for a host or a value in a log, span or error. _Why:_ the broker is shared by every tenant's pods, so it is the one place where a wrong route or a missing check crosses tenants ([ADR-0107](../adr/0107-run-sandbox-and-secrets.md)).
- **MUST** put nothing else in the pod: no App private key, no webhook secret, no database or Temporal access, no other project's credential.
- **MUST** run as non-root (uid 10001) under `restricted` Pod Security, no privilege escalation, all capabilities dropped, `RuntimeDefault` seccomp (a locked `setup` or `agent` uses `agentdesk/room.json`), with CPU/memory/ephemeral-storage limits (one cpu and memory limit on the pod when any container is locked) and a workspace on a per-run volume (`PersistentVolumeClaim` `run-{runId}`, mounted once at `/workspace`, size from `RUN_POD_WORKSPACE_SIZE_LIMIT`, no `subPath`). The workspace token is a mounted Secret file and the agent credential reaches the pod as a placeholder (with the broker off, as the real value in the agent's env), both created fresh for each pod. The Codex and OpenCode CLIs keep their own login store (Codex `auth.json`, OpenCode's credential table) under `$HOME` on the claim for the life of the volume; the worker deletes the claim when the run ends or the keep time expires ([ADR-0108](../adr/0108-run-lifecycle.md)). Setup-test pods keep an `emptyDir` with a size limit.
- **MUST** run run pods under a sandboxed RuntimeClass (gVisor, Kata) in production: the config refuses an unset `RUN_POD_RUNTIME_CLASS` unless `RUN_POD_ALLOW_SHARED_KERNEL=true`. _Why:_ a kernel escape from the shared kernel reaches other tenants' pods and Secrets on the node. `RUN_POD_USER_NAMESPACE=true` adds `hostUsers: false` where the cluster supports it.
- **MUST** keep `backoffLimit: 0` and `activeDeadlineSeconds` = the run's time allowance + 120 s as the backstop to the workflow timer. The allowance is `timeout_seconds`; only the worker raises it, to a whole number of limits, for a working pod of a project with Auto requeue ([ADR-0107](../adr/0107-run-sandbox-and-secrets.md), [ADR-0108](../adr/0108-run-lifecycle.md)).
- **MUST** pin the runner image (and Claude Code version) by digest. _Why:_ a floating tag is an unreviewed code change inside every run.
- Pod output is untrusted. A pod can print any `agentdesk: state …` line (or a legacy `turn started` / `turn finished` line, still parsed for one release) at will; **MUST NOT** let a pod's output affect anything beyond its own run (no cross-run, cross-project or cross-org effect, no Kubernetes call derived from log content).
- Repo content runs code in the pod (`.claude/settings.json` hooks, `.mcp.json`, the Codex `.codex/` config, `opencode.json`). This is accepted only because of the invariants above; weakening any of them reopens it.
- Known risk (checked on Claude Code 2.1.357): a repo's `.claude/settings.json` `env` block overrides the `ANTHROPIC_BASE_URL` the Job sets, so a run's agent can be pointed at another address and receive its credential. The launch line shows the configured address, not the effective one. Needs the planned egress proxy; not fixed in the runner. Accepted risk for Codex and OpenCode too, not checked on the pinned versions (Codex 0.179.0, OpenCode 2.6.7): the runner pre-trusts the repo directory, so a repo `.codex/config.toml` may set `openai_base_url` or a custom model provider, and a repo `opencode.json` may override a provider `baseURL`, and either could receive the credential. The runner also trusts the repository folder for GitHub Copilot CLI (1.0.129), so the repository's own hooks, skills and MCP servers load and run with the run's values; whether they can point the agent at another address is not checked. Mitigation now: a dedicated low-limit key per project.

- Not built (known gaps, tracked in [ADR-0107](../adr/0107-run-sandbox-and-secrets.md) and [ADR-0105](../adr/0105-provider-plugins-and-connections.md)): the run namespace manifests (NetworkPolicy, Pod Security label, RBAC, ResourceQuota), an egress allow-list for run pods (the pod-start check of the agent's address can be outrun by a name that changes its answer), a signed marker for protocol lines the agent prints, and out-of-process plugins.

## 5. Untrusted input

Untrusted: ticket titles and bodies, comments and their args, labels, author names, branch names, repo file contents (including skills), pod log output, webhook payloads, query strings.

- **MUST** assume ticket and comment text is a prompt-injection attempt. Controls in order: only the bot or an author the plugin reports as trusted can trigger (GitHub: `OWNER`/`MEMBER`/`COLLABORATOR`; checked identically for polled comments), then the run owner (for a person, the Agent Desk user mapped to the commenter) must hold `run:create` on the project ([ADR-0106](../adr/0106-ticket-intake-and-triggers.md)); short-lived workspace token (§4); contained pod; branch protection on the default branch.
- **MUST NOT** interpolate untrusted text into shell commands, `tmux` command strings, `exec` commands, SQL, Kubernetes object names, labels or annotations. _Why:_ each is an injection sink.
- **MUST** pass untrusted text to the pod only as an env value (`PROMPT`) consumed as a quoted variable (`"$PROMPT"`), never spliced into the entrypoint script. A ticket reply for a resumed run (`RESUME_NOTE`) is written by the entrypoint to a file on the run volume and the agent is told to read it as untrusted text; it never enters a command line.
- **MUST** build Kubernetes names and labels only from ids we generate (`run-{runId}`, `org-{orgId}-agent-{agentId}`).
- **MUST** call `exec` with an argv array of constants (`['tmux', 'attach', '-t', 'agent']`), never a string built from input.
- **MUST** parse commands with the anchored regex on the first line only (`^/([a-z0-9-]+)(\s+.*)?$`); validate skill names and commands with `SlugName`. _Why:_ skill names become repo paths (`.claude/skills/<name>/SKILL.md`), so path traversal must be impossible.
- **MUST** render ticket, comment, skill and scrollback text in the web app as text (React escaping); no `dangerouslySetInnerHTML` without a sanitizer. Do not enable xterm addons that write the clipboard or open links without confirmation.
- **MUST** validate redirect targets (`redirect=` on sign-in/dev-login, install callbacks) as same-origin relative paths; `redirect=https://evil.example` → 400.
- **MUST** sign and verify the `state` on connection install callbacks (`{orgId, userId}` signed with `BETTER_AUTH_SECRET`), and verify the user can access the external installation before linking it to an org.

```ts
// Bad: args from a comment reach a shell
await gateway.exec(pod, ['sh', '-c', `echo ${args} > /tmp/a`]);
// Good: constant argv; user text only travels inside PROMPT
await gateway.exec(pod, ['agentdesk-end']);
```

## 6. Authorization on every endpoint

- **MUST** require a session on every `/api/*` route, SSE stream and the terminal WebSocket. Tenant routes run under `withOrg(activeOrganizationId)` after a membership check; the `user` and `platform` route kinds have no org check ([ADR-0104](../adr/0104-access-control-rbac.md)). Public exceptions are explicit and short: `/auth/*`, `GET /api/auth-methods`, the first-run setup routes `GET /api/login-setup/login-plugins` and `POST /api/login-setup/login-methods` (the `x-setup-code` header instead; 404 once any sign-in method exists), `/webhooks/:provider/:orgId/:connectionId` (signature instead; its `HEAD` probe reads nothing), the dev-only `/webhooks/:provider` (404 outside dev routes), `/healthz`, `/readyz`, `/api/docs` (not served in production), and the dev-only `/dev/oidc/*` (404 unless `AUTH_DEV_LOGIN` is on outside production).
- **MUST** deny by default: an `/api` route with no `routeAccess` entry is refused, and a new controller without the session guard fails review. `apps/api/test/authz.int.test.ts` checks that every `/api` route has an entry.
- **MUST** check project access for project-scoped routes, not just org membership. The model (permission, role, scope; assignments add up) and the guard order are in [ADR-0104](../adr/0104-access-control-rbac.md); every route names its permission in `routeAccess` (`packages/contracts`).
- **MUST** authorize the terminal on connect: session (else close 4401), `terminal:attach` on the run's project, with ownership for members; a missing permission or an out-of-scope project is 4403 ([ADR-0104](../adr/0104-access-control-rbac.md)), session not ending and run not paused (else 4410), run `running`, `idle` or `done` (else 4409). The other close codes and the check order are in [ADR-0110](../adr/0110-live-view-terminal-sse-transcript.md). _Why:_ `pods/exec` is shell-equivalent.
- **MUST** check the `Origin` header on the terminal WebSocket upgrade and SSE against `PUBLIC_ORIGIN`; a WebSocket upgrade with no `Origin` is refused (4403). _Why:_ browsers send cookies on cross-site WebSocket upgrades (cross-site WebSocket hijacking).
- **MUST NOT** give Kubernetes credentials, exec URLs or pod names to the browser; the api relays.
- **MUST** use `SameSite` + `HttpOnly` + `Secure` (outside localhost) session cookies via better-auth; keep the SPA same-origin with `/api` so no CORS is configured.
- **MUST** keep dev-only surfaces (`/auth/dev-login`, `/dev/*`) unregistered in production, and keep the sign-in ones (`/auth/dev-login`, `/dev/oidc/*`) answering only loopback clients, read from the socket, never from a header. The API binds `127.0.0.1` outside production by default. _Why:_ dev login signs in as any handle, including the seeded platform admin.
- **MUST** key sign-in rate limits on the client's address: the API resolves it from the socket, or from `X-Forwarded-For` only when the socket peer is in `TRUSTED_PROXY_CIDRS`, and hands better-auth that one header. _Why:_ a shared bucket lets one client lock everyone out of sign-in, and a trusted client header lets a client pick its own bucket.
- **MUST** write `audit_log` for every mutating `/api` call (the audit interceptor).

## 7. Dependencies and scanning

| Control                                                                    | Status                                                            |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `pnpm-lock.yaml` committed; installs with `--frozen-lockfile` in CI        | lockfile exists; CI **(planned)** (`ci.yml`)                      |
| pnpm 10 does not run dependency install scripts unless allowed             | default; adding a package to `onlyBuiltDependencies` needs review |
| Dependency vulnerability scan (`pnpm audit` or Dependabot/Renovate alerts) | **(planned)**                                                     |
| Secret scanning (gitleaks in CI and pre-commit; GitHub push protection)    | **(planned)**                                                     |
| Base images and runner image pinned by digest                              | built (`scripts/app-images.test.ts`)                              |
| Build provenance attested                                                  | **(planned)** with `release.yml`                                  |
| conftest gate P2 hardening, P4 secret contract, P5 run sandbox             | **(planned)**; this repo holds no deployment manifests            |
| e2e asserts a run pod cannot reach `postgres:5432` or `169.254.169.254`    | **(planned)** in `e2e.yml`                                        |

- **SHOULD** prefer well-maintained packages; justify any new dependency that touches auth, crypto, Kubernetes or process execution in the PR description.

## 8. Changes that require security review

Request a security-focused reviewer (and run `/security-review`) when a change touches:

- Auth, sessions, cookies, the session/org guards, OAuth/OIDC config, account linking, `redirect` handling.
- `withOrg`, RLS policies, database roles/grants, or any new `SECURITY DEFINER` function.
- Webhook verification, the intake pipeline, command parsing, or the authorization step of the router.
- `SecretStore`, `redact`, `redactBody`, logger redaction, anything that stores or forwards run output.
- `buildRunJob`, the runner image or entrypoint, the prompt template, Claude Code permission mode or settings.
- The terminal relay, SSE endpoints, or any new WebSocket.
- RBAC, NetworkPolicy, Pod Security, ResourceQuota, or the conftest policies.
- Code-host App permissions, token scope or lifetime.
- An agent adapter (`packages/core/src/adapters/agents/`) or the guarded transport (`packages/core/src/net/guarded-http.ts`).
- A new provider adapter, or a new public (unauthenticated) route.

## 9. Incidents

If a secret leaks, a run goes rogue or tenant data is exposed, follow [docs/runbooks/incident-response.md](../runbooks/incident-response.md). Every incident fix ships with a regression test.

## Checklist

```
- [ ] No secret value in Postgres, logs, Temporal inputs/results, SSE, API responses, errors, comments, Job env literals
- [ ] Secrets referenced by name; delivered to pods only via the per-run Secret (`secretKeyRef` env; the workspace token as a mounted file, no `envFrom`)
- [ ] Run output redacted with the run's token + credential before storage; new token formats added to redact
- [ ] Webhook: raw body, constant-time compare, verify before any write, fail closed, dedupe
- [ ] Run pod: no SA token, egress except-list intact, single-repo ≤1h token refreshed before expiry, timeout ≤604800, non-root restricted, image by digest
- [ ] Untrusted text never in shell/exec/tmux/SQL/k8s names; exec uses constant argv; names validated as SlugName
- [ ] Every route/SSE/WS authenticated + org + project check; terminal close codes 4401/4403/4409/4410/4412; Origin checked
- [ ] Dev-only surfaces disabled in production
- [ ] Touches an item in §8 → security reviewer requested
```
