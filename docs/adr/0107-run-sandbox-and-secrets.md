# 0107. Run sandbox and secrets

- Status: Accepted
- Last verified: 2026-12-20 against e371214a
- Replaces: ADR-0010, ADR-0011, ADR-0012, ADR-0019, ADR-0021 (token part), ADR-0022 (volume part), ADR-0038 (project env vars and secrets), ADR-0046 (old numbers, for search)

## Scope

What a run pod is, what it holds and how credentials reach it: the Job and its hardening, the per-run volume, the Secrets, the workspace token, the runner image and its start phases, and redaction. When a pod is started, parked, resumed or ended is in [0108](0108-run-lifecycle.md); admission and pod size in [0109](0109-capacity-and-admission.md); the terminal and transcript in [0110](0110-live-view-terminal-sse-transcript.md); agent kinds, models and prompts in [0111](0111-agents-models-prompts-usage.md); deployment wiring in [0113](0113-build-ci-and-deployment.md).

## Access

All project level; `packages/contracts/src/route-access.ts`. Tenant data touched: the project's runners, each runner's env rows and setup script, its agents and their credential Secrets.

| Route                                            | Permission                         |
| ------------------------------------------------ | ---------------------------------- |
| Agent credential write                           | `secret:update`                    |
| Runner env list; plain vars create, edit, remove | `setup:read`; `setup:update`       |
| Runner secrets create, edit, remove              | `secret:update`                    |
| Runner setup script read; write                  | `setup:read`; `setup:update`       |
| Start or end a setup test on a runner            | `setup:test`                       |
| Duplicate a runner (copies its secrets)          | `setup:update` and `secret:update` |

The runner routes name a `:runnerId`; the project routes for env, setup script and setup tests stay as aliases that act on the project's default runner. `packages/contracts/src/route-access.ts`, `apps/api/src/setup/project-env.controller.ts`

## Decision

### Job and pod

- Every pod start is one Kubernetes Job `run-{runId}` (one pod, container `agent`) in `RUNS_NAMESPACE` (default `agentdesk-runs`), labelled `agentdesk/run-id`, `agentdesk/project-id` and `agentdesk/org-id`. A resume makes a new Job of the same name. `packages/core/src/kube/job-spec.ts`, `packages/core/src/kube/gateway.ts`
- All sandbox Jobs (runs and setup tests) MUST be built by the one `podJob` function, so their pod shape cannot drift. `packages/core/src/kube/job-spec.ts`
- Pod hardening: uid, gid and fsGroup 10001, `runAsNonRoot`, `RuntimeDefault` seccomp, all capabilities dropped, no privilege escalation, `automountServiceAccountToken: false`, `enableServiceLinks: false`, `restartPolicy: Never`. `packages/core/src/kube/job-spec.ts`
- `backoffLimit: 0`; `activeDeadlineSeconds` is the pod's time allowance + 120 s (a backstop to the workflow's timer); `ttlSecondsAfterFinished: 3600`. `packages/core/src/kube/job-spec.ts`
- Untrusted text (the prompt, setup script, refs, project values, model) MUST reach the pod only as env `value:` fields, never in a command line. Every `$` in a plain value is doubled so the kubelet does not expand `$(NAME)`. `packages/core/src/kube/job-spec.ts`
- Optional node selector, tolerations and runtime class come from `RUN_POD_*` config. `packages/core/src/config.ts`
- No run checks out a change request whose head is in a fork: its code (repo hooks, `.mcp.json`, scripts) is written by someone outside the repository and would run with the project's credentials. Before minting anything for a fresh pod on a `pr` ticket, the worker asks the code plugin's `changeRequestSource` (GitHub: the PR's head and base repository ids, a deleted fork counts as a fork; GitLab: source and target project ids); `fork`, or a plugin without the method, fails the run non-retryably (`ForkChangeRequest`) before a token, Secret, volume or Job exists; the run row and its ticket comment are still made at intake. A resume checks nothing out and asks nothing. `packages/plugin-sdk/src/plugins.ts`, `plugins/github-scm/src/code.ts`, `plugins/gitlab-scm/src/code.ts`, `apps/worker/src/activities/run.activities.impl.ts`

### Network

- Run and setup-test pods (label `app.kubernetes.io/managed-by: agentdesk`) are fenced by the NetworkPolicy `agentdesk-run-pods` in `RUNS_NAMESPACE`: no ingress; egress only to cluster DNS (`k8s-app: kube-dns` in `kube-system`, port 53) and to public addresses, with private, shared, loopback, link-local (cloud metadata) and reserved IPv4 and IPv6 ranges excepted (Azure's wire server `168.63.129.16` and NAT64 included); `RUN_EGRESS_ALLOW_CIDRS` adds private CIDRs an operator needs (a private git host or package mirror, a node-local DNS cache; an agent's API address must still be public). So code in a pod cannot reach Postgres, Temporal, the API, the Kubernetes API's cluster address or node credentials. `packages/core/src/kube/network-policy.ts`
- With `RUN_NETWORK_POLICY=managed` (the default) the worker creates or replaces the policy at start, before it polls for work, and does not start when it cannot (most often missing RBAC on `networkpolicies`); `external` means the operator ships an equivalent policy; `off` is refused in production. The policy only binds on a CNI that enforces NetworkPolicy. `apps/worker/src/main.ts`, `packages/core/src/config.ts`

### Credential proxy

- The agent's API credential (an API key or a subscription token; not a credentials file the CLI refreshes itself) does not reach the agent container when `RUN_CREDENTIAL_PROXY=on` (the default) and the agent kind declares `credentialProxy` for the credential type. The pod then has a native sidecar (`initContainers` with `restartPolicy: Always`, Kubernetes 1.29+) `credential-proxy`: same image, uid 10002, read-only root, no volumes, and the one `secretKeyRef` for the credential. It listens on `127.0.0.1:8787` and sends each request to one upstream (the agent's custom address, else the kind's default) with the real credential in place of whatever the agent sent; the target host never comes from the request, every DNS answer is checked against the blocked ranges, and errors leave as a fixed text. The agent container gets a placeholder under the credential's env name, the proxy address as its API address (`launchEnv` with the proxy as `baseUrl`, plus the kind's `baseUrlEnv`, Codex `OPENAI_BASE_URL`), `AGENTDESK_CREDENTIAL_PROXY_PORT`, and `AGENTDESK_AGENT_ENDPOINT` when the address is custom. Code in the agent container can call the API through the proxy while the run lives, but cannot read the credential. `packages/plugin-sdk/src/agent.ts`, `packages/core/src/kube/job-spec.ts`, `images/runner/agents/credential-proxy.mjs`, `apps/worker/src/activities/run.activities.impl.ts`

### Volume

- A run's workspace and agent home live on a per-run PVC `run-{runId}` (ReadWriteOnce, size `RUN_POD_WORKSPACE_SIZE_LIMIT`, default 4Gi), mounted at `/workspace` (repo in `/workspace/repo`, `HOME=/workspace/home`). It outlives each pod so a parked run can resume. `apps/worker/src/activities/run.activities.impl.ts`, `packages/core/src/kube/job-spec.ts`
- The claim uses `RUN_VOLUME_STORAGE_CLASS`. Production config refuses to start without it, since the cluster default can retain deleted data; dev falls back to the default class. `packages/core/src/config.ts`
- Setup-test pods use an `emptyDir` workspace with the same size limit. A small in-memory `emptyDir` at `/run/agentdesk` holds the runner's stop, exit and attach files. `packages/core/src/kube/job-spec.ts`

### Secrets

- The agent credential is stored through the `SecretStore` as `org-{orgId}-agent-{agentId}`; each secret entry of a runner as `org-{orgId}-env-{entryId}`. Both live in `APP_NAMESPACE`. Postgres MUST hold only names and metadata (`agents.credential_secret_name`, type, updated-at; env rows with kind and name), never a value. The worker derives the Secret names from ids rather than reading the column. `packages/core/src/secrets/secret-store.ts`, `packages/db/src/schema/app.ts`
- Duplicating a runner copies each secret value server-side into a new Secret for the copy's own entry (the value never reaches the client, a log or the audit row); the route needs `secret:update` as well as `setup:update`, checked in the service before the source is read, whether or not the source has secrets. `apps/api/src/runners/runners.service.ts`, `apps/api/src/runners/runner-duplicate.ts`
- Deleting a project, runner, agent or env entry deletes its Secret(s) through the `SecretStore` (after the database delete; a failure is only logged). `apps/api/src/projects/projects.service.ts`, `apps/api/src/runners/runners.service.ts`, `apps/api/src/agents/agents.service.ts`, `apps/api/src/setup/project-env.service.ts`
- Per pod the worker writes a Secret `run-{runId}` (setup tests: `setup-test-{id}`) in the run namespace holding `REPO_CLONE_URL` (no credential in it), `workspace-token`, the credential keys, the board variables and the secret values of the run's runner. `apps/worker/src/activities/run.activities.impl.ts`
- The Job MUST NOT use `envFrom`. The repo URL, credential keys, board variables and project secrets become env only through `secretKeyRef` (a proxied credential only in the proxy container); the workspace token is mounted as a file (mode 0440, group-readable) and is never an env var. `packages/core/src/kube/job-spec.ts`
- The pod reads the board ticket itself, as it reads the repo: comments and changes made during the run must reach the agent. When the project has a board connection of its own (not the code connection), the worker asks that connection's board plugin for `podEnv` (Trello: `TRELLO_API_KEY` and `TRELLO_TOKEN`, the key and token saved on the connection) and writes the values into the run Secret. Every run of such a project gets them, whichever side its ticket is on. A board plugin without `podEnv` (Jira) gives the pod no board credential. They reach the pod as `secretKeyRef` env, are read fresh at every pod creation (a resume included) and are not refreshed in a running pod. A name that is not upper-case letters, digits and underscores fails the start (`PodEnvInvalidError` from the host); a name that clashes with a key of the run Secret (the repo URL, the workspace token, the agent credential) or with a project secret fails it non-retryably, naming the variable only. Board plugins ship with the platform, so a name that clashes with a plain platform env (`AGENTDESK_*`, `PROMPT`) is not checked here. A board connection that needs a reconnect or has no plugin adds nothing, and the run still starts. `packages/plugin-sdk/src/plugins.ts`, `packages/core/src/providers/host.ts`, `plugins/trello-tracker/src/board.ts`, `apps/worker/src/activities/run.activities.impl.ts`
- A setup test pod receives only the secrets of the test's own runner that its setup script names as whole words, plus the workspace token and repo URL. `apps/worker/src/activities/setup-test.activities.impl.ts`
- A run's variables, secrets and setup script come from its runner (`runs.runner_id`), not from the project; a setup test uses the variables and the editor script of the runner it was started on, and its pod gets the size reserved for it at admission (its runner's size then; the setup test default of the `RUN_POD_CPU_LIMIT` CPU and 2Gi when the runner has none). A runner deleted after a setup test started fails that test. `apps/worker/src/activities/run.activities.impl.ts`, `apps/worker/src/activities/setup-test.activities.impl.ts`, `packages/core/src/runners/resolve.ts`
- Env rows are authoritative and are read at each pod creation, so a save reaches only pods created after it. Plain values go into the Job env in clear; secret values go into the Secret. `apps/worker/src/activities/project-env.ts`
- An env name that clashes with a platform name, a reserved name or another entry fails the run non-retryably, naming the variable only. `packages/contracts/src/schemas/env.ts`, `packages/core/src/kube/job-spec.ts`
- Secret values, tokens and the setup script MUST NOT enter workflow history, logs, events, errors, the `audit_log`, ticket comments or API responses; they stay inside the activity that reads them. `apps/worker/src/activities/run.activities.impl.ts`

### Workspace token

- The workspace token is minted inside the activity by the code plugin and written only to the Secret. The run workflow refreshes it with `replaceSecretData` at 75% of its remaining life (at least 60 s; 2700 s when the plugin gives no expiry). A failed refresh retries every 60 s, then every 300 s, and does not end the run, except that a suspended org (`OrgSuspended`) ends it as a cancel ([0103](0103-identity-sign-in-and-orgs.md)). `apps/worker/src/workflows/token-refresh.ts`, `apps/worker/src/workflows/run.workflow.ts`
- Only a provider that can mint a short-lived, repo-scoped token does so (a GitHub App). A connection holding a stored personal token passes that token itself to the pod; a GitLab group access token (bot username `group_<id>_bot`) is refused. `plugins/github-scm/src/code.ts`, `plugins/gitlab-scm/src/code.ts`
- In the pod, a git credential helper (answering only for `AGENTDESK_GIT_HOST`) and the `gh` and `agentdesk-tool` wrappers read the token file on every call, so a rotated token is used at once. Setup-test tokens are not refreshed. `images/runner/git-credential-agentdesk`, `images/runner/bin/gh`, `images/runner/bin/agentdesk-tool`

### Runner

- The entrypoint starts the agent CLI in a detached tmux session `agent` through `agentdesk-session`. Claude runs with `--permission-mode bypassPermissions` and Codex with `--dangerously-bypass-approvals-and-sandbox`, because the pod is the sandbox. The network fence is in Network above; a Pod Security label for the run namespace is provided by the platform, not by this repo. `images/runner/entrypoint.sh`, `plugins/claude-agent/runner/commands.sh`, `plugins/codex-agent/runner/commands.sh`
- The image is built from a context assembled by `scripts/runner-context.mjs`: `images/runner` plus each `plugins/<id>-agent/runner` folder, which the Dockerfile copies to `agents/<id>/`. CI builds the runner image from that context (the `images` job in `.github/workflows/ci.yml`). `scripts/runner-context.mjs`, `.github/workflows/ci.yml`, `images/runner/Dockerfile`
- Status hooks are installed as managed settings (`/etc/claude-code`, `/etc/codex`, an OpenCode plugin), so repo config cannot disable them. Each `managedConfigs` entry of a plugin's `runner.json` is copied to its `/etc` target at build, and the hooks cover the status, subagent and tool events the activity mapper needs. `images/runner/Dockerfile`, `plugins/claude-agent/runner/managed-settings.json`, `plugins/codex-agent/runner/managed-config.toml`, `plugins/opencode-agent/runner/managed-config.json`, `plugins/opencode-agent/runner/prepare.sh`
- The entrypoint owns the pod's end: `agentdesk-end` only creates a stop file, and the entrypoint saves the scrollback, kills tmux and prints one end line. `images/runner/bin/agentdesk-end`, `images/runner/entrypoint.sh`
- Fresh start phases, in order: clone and checkout, approved-store plugins, runner tools, setup script, then the agent. A resume skips all of them and needs a saved session on the volume (exit 79 otherwise). `images/runner/entrypoint.sh`
- Plugins install only from stores named in `RUN_PLUGIN_MARKETPLACES`, from the configured source, never a repo-supplied one. `select-plugins.mjs` parses the repo settings as JSON with strict slugs; values reach `claude` as argv under `timeout 120`; a failure only warns. `plugins/claude-agent/runner/select-plugins.mjs`, `images/runner/entrypoint.sh`
- Runner tools come only from the code connection's plugin, re-validated in `buildRunJob` (name, version, https URL, sha256, `tokenEnv`) and passed as `AGENTDESK_RUNNER_TOOLS`. Any install failure prints `agentdesk: tool <name> failed` and exits 86. Setup tests get no tools. `packages/core/src/kube/job-spec.ts`, `images/runner/install-tools.mjs`
- A resume reply from a ticket reaches the agent as a file, not as prompt text: the entrypoint writes `RESUME_NOTE` to `$HOME/.agentdesk/resume-note.txt` (mode 0600, on the run volume), unsets the variable, and the agent's first resume prompt is a fixed frame that names the file and marks its content as untrusted ticket text. `RESUME_NOTE` itself is still an env value in the pod spec. `images/runner/entrypoint.sh`, `images/runner/agents/claude/commands.sh`, `packages/core/src/kube/job-spec.ts`
- With the credential proxy the runner waits up to 30 s for the proxy's port before it starts the agent. `images/runner/entrypoint.sh`
- Before the agent starts (fresh or resume), the runner resolves the agent's custom API address (with the proxy: `AGENTDESK_AGENT_ENDPOINT`, not the loopback address) again and exits 80 (`agentdesk: agent address refused`) when any answer is private, loopback, link-local or otherwise non-public; a name that does not resolve is allowed with a warning. The worker has no special handling of exit 80: it is a pod that ended before the agent started. `images/runner/agents/endpoint-guard.mjs`, `images/runner/entrypoint.sh`
- The setup script is written to a file and run as `bash <file>` under the operator setting `RUN_SETUP_TIMEOUT_SECONDS` (max 3300, default 600; passed to the pod as `SETUP_TIMEOUT_SECONDS`), with its process group killed afterwards; output is prefixed `setup| `. A failure exits 78 in a run. `images/runner/entrypoint.sh`, `packages/core/src/config.ts`

### Redaction

- Stored run output, notes, transcripts, the final prompt, comments and errors are redacted with: every value in the run Secret, the board variables included (except the credential version marker), the agent credential (and the values inside a pasted JSON credential), built-in token patterns, PEM private keys and the token shapes plugins declare. Values shorter than 6 characters are not used, so shorter project secrets are refused. `packages/core/src/redact.ts`, `apps/worker/src/activities/run.activities.impl.ts`
- During a run the list is re-read every 30 s; first-read values plus the 8 most recent new ones are kept. A token the refresh activity has just written is also reported to the follower of that Job in the same worker, which redacts it at once; the re-read is the fallback when the follower is in another worker process. `apps/worker/src/activities/follow-core.ts`, `apps/worker/src/activities/run.activities.impl.ts`

## Why

A fresh pod per start bounds time, memory and disk, and cancel is a Job delete. The volume keeps the session across pods. Keeping secrets in Kubernetes Secrets means a database dump or an RLS bug cannot leak them. A token refreshed in place lets a run of up to 7 days outlive a provider's token lifetime. Rejected: one long-lived token (providers cap it at one hour); chaining pods (loses the session).

## Consequences and known gaps

- Not built: the workspace token file, the board variables and the runner's secrets stay readable by the agent inside the run pod (they let it post as the connection's account, and a stored personal token lasts as long as it is valid), as do credentials files (Codex and OpenCode sign-in files) and every credential when `RUN_CREDENTIAL_PROXY=off`, as `docs/conventions/security.md` records; the agent can still spend the proxied credential through the proxy while its run lives; a Pod Security label, RBAC and a ResourceQuota for the run namespace; a host allow-list for egress (the policy fences private ranges, not public hosts); and a signed marker, so the agent can still print protocol lines.
- The proxy sidecar needs native sidecars (Kubernetes 1.29+); on an older cluster the pod stays in Init until its deadline, and the worker does not check the server version. Its small requests (50m CPU, 64Mi) are not counted in admission or the fake gateway. The NetworkPolicy is applied once at worker start, so a policy deleted later is not noticed until the next start, and `external` is not checked at all.
- The credential proxy's behaviour with each agent CLI (Claude Code with an API key and with a subscription token, Codex and OpenCode with an API key) is pinned by unit tests of the proxy and the pod spec, not by a run against the real APIs.
- Plain project values are stored and shown in clear and are not redacted.
- The built-in redaction patterns name GitHub token prefixes in core, outside a plugin.
- Plugin installs, tool downloads and clones need egress to GitHub and artifact hosts.
- `runs_runner_idx` is created in the same transaction as the runner columns, not with `CREATE INDEX CONCURRENTLY` in its own migration, so the migration blocks writes to `runs` while the index builds. `packages/db/migrations/0081_runners.sql`
- OpenCode's own approvals are not switched off; a permission prompt is reported as `needs_input approval`.

## Related

[0105](0105-provider-plugins-and-connections.md), [0108](0108-run-lifecycle.md), [0109](0109-capacity-and-admission.md), [0110](0110-live-view-terminal-sse-transcript.md), [0111](0111-agents-models-prompts-usage.md), [0113](0113-build-ci-and-deployment.md). Issues #34, #176, #399.
