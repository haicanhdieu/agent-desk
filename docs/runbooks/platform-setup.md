# Set up the platform

Use this to stand up a new Agent Desk platform (api, worker, web) on Postgres, Temporal and Kubernetes, and to make the first person a platform admin. For a local stack, use [local-dev.md](local-dev.md) instead; it does steps 3 to 5 for you (see "Local stack" below).

Platform admins live in the `platform_admins` table ([ADR-0103](../adr/0103-identity-sign-in-and-orgs.md)). Nobody is a platform admin until step 5 has run, and every `/api/platform/*` route answers 403 until then.

## 1. Prerequisites

- Postgres 18 and Temporal reachable from where the api and worker run.
- A Kubernetes cluster for the run pods.
- Images built for the four components: `apps/api/Dockerfile`, `apps/worker/Dockerfile`, `apps/web/Dockerfile` (build from the repository root, for example `docker build -f apps/api/Dockerfile .`) and the runner image (`images/runner/`, built from the context that `node scripts/runner-context.mjs <dir>` assembles with `plugins/*-agent/runner`). CI builds them in the `images / build` job and checks them with `scripts/smoke-app-images.sh <api|worker|web|runner>`.

### Preparing the servers

Each runner has two network profiles, Setup and Agent run; both start at Limited on a new runner. A run or setup test with a None or Limited container needs Kubernetes 1.34+ with cgroup v2 and prepared nodes. On a node that is not prepared it is refused with "the network limit could not be set up"; a pod whose containers are all Full works everywhere. Do this once on every node that takes run pods:

| Part            | What to do                                                                                                                                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Seccomp profile | Copy `images/runner/seccomp/room.json` (the runner image holds it as `/usr/local/share/agentdesk/seccomp/room.json`) to `agentdesk/room.json` in the kubelet's `seccomp` folder, by default `/var/lib/kubelet/seccomp/`. |
| gVisor nodes    | Set `pod_annotations = ["dev.gvisor.*"]` for the runsc runtime in containerd.                                                                                                                                            |
| `nft_tproxy`    | Nothing, unless the node blocks module loading; then load it.                                                                                                                                                            |

Then check the cluster with [network-access-cluster-check.md](network-access-cluster-check.md).

## 2. Configure

The api and worker read their config through `packages/core/src/config.ts`. These keys are required (the config refuses to start without them), except `KUBE_MODE`, which defaults to `fake` and which production refuses, so set it there:

| Key                                      | Value                                                          |
| ---------------------------------------- | -------------------------------------------------------------- |
| `PUBLIC_ORIGIN`                          | The URL people open the web app at (a valid URL)               |
| `DATABASE_APP_URL`                       | Runtime connection as `agentdesk_app` (RLS enforced)           |
| `TEMPORAL_ADDRESS`, `TEMPORAL_NAMESPACE` | Where Temporal listens and the namespace to use                |
| `BETTER_AUTH_SECRET`                     | At least 32 characters                                         |
| `RUNNER_IMAGE`                           | The runner image the run pods use                              |
| `KUBE_MODE`                              | `kubeconfig` or `incluster` in production (`fake` is dev only) |

The migrate step (`apps/api/src/migrate.ts`) also needs `DATABASE_ADMIN_URL` and three passwords it sets on the database roles: `AGENTDESK_OWNER_PASSWORD`, `AGENTDESK_APP_PASSWORD` and `TEMPORAL_PASSWORD`. The URLs in `DATABASE_APP_URL` and `DATABASE_OWNER_URL` must use the same passwords.

The `api` and `worker` images already set `NODE_ENV=production`, so these rules apply without a setting, and `/api/docs` (Swagger) is not served. `DATABASE_OWNER_URL` (connection as `agentdesk_owner`) and `DATABASE_ADMIN_URL` (a Postgres superuser on the `postgres` database) are optional for the api and worker; only the migrate step needs the admin URL and fails without it.

**Agents.** With `PROVIDER_PLUGINS` unset, every agent the build ships is installed. A deployment that sets its own list MUST add `gemini-cli-agent` to offer Gemini CLI and `github-copilot-cli-agent` to offer GitHub Copilot CLI. The runner image and the worker MUST be deployed together.

**Gemini CLI sign-in renewal (optional).** For agents that use a pasted Google sign-in file, set `AGENTDESK_GEMINI_OAUTH_CLIENT_ID` and `AGENTDESK_GEMINI_OAUTH_CLIENT_SECRET` on the worker to the published OAuth client values of Gemini CLI, the secret through your secret manager. Without them a sign-in is used until its token expires and is not renewed; the worker log does not say that the variables are missing (during a run it shows at most a generic `agent sign-in refresh failed` warning). API key and Vertex AI agents need neither.

Rules the config enforces when `NODE_ENV=production`:

- `AUTH_DEV_LOGIN` must not be `true`, `PROVIDER_PLUGINS` must not name a fake plugin, and `KUBE_MODE` must not be `fake`.
- `RUN_VOLUME_STORAGE_CLASS` must name a storage class with `reclaimPolicy: Delete`.
- `RUN_POD_RUNTIME_CLASS` must name a sandboxed RuntimeClass (gVisor, Kata) for run pods, or the api and worker do not start. Set `RUN_POD_ALLOW_SHARED_KERNEL=true` only when every tenant on the cluster is trusted ([ADR-0107](../adr/0107-run-sandbox-and-secrets.md)).

Not enforced by the config, but set it: `TRUSTED_PROXY_CIDRS`, a comma-separated list of your ingress or load balancer CIDRs (no `/0`). Sign-in rate limits count per client address, and without it every client behind the ingress shares one bucket; `X-Forwarded-For` is read only from a peer in the list ([ADR-0113](../adr/0113-build-ci-and-deployment.md)).

- GitHub App credentials are no longer deployment config: `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_PRIVATE_KEY` and `GITHUB_WEBHOOK_SECRET` are removed, and each project connects its own GitHub App on its Connections page (App ID, slug, `.pem` key, and optionally client id, client secret and webhook secret; [ADR-0105](../adr/0105-provider-plugins-and-connections.md)). Delete the four keys from your environment.
- Sign-in is not deployment config either: the environment settings that used to name the GitHub sign-in credentials and the OIDC providers are no longer read, and a leftover value is ignored. Add the sign-in methods in the app (step 6, [ADR-0103](../adr/0103-identity-sign-in-and-orgs.md)).
- Upgrading: old provider webhooks registered by the shared App must be deleted by hand at GitHub. Comments on a webhook side between the upgrade and re-registration are missed. Connections that used the shared App need Reconnect with the project's own App. Rollback is forward-only: restore from backup.

### Comment ids and change request links from the credential broker

With this set, a `/command` that a run posts starts the next run even when the agent hid the command's output: the broker reads the new comment's id and the worker collects it ([ADR-0107](../adr/0107-run-sandbox-and-secrets.md)). Without it, only ids the run printed are used. The same setting links the change requests a run creates to the run, also when their output was hidden; without it, only links the run's hook reported and the code host confirms are used. Set it up in this order:

1. Roll out the new broker image to **all** replicas.
2. Roll out the new worker (never before the brokers: an older broker refuses a grant made for collecting comment ids or change request links).
3. Add a headless Service (`clusterIP: None`, `publishNotReadyAddresses: true`) for the broker's health port (`BROKER_HEALTH_PORT`, 3129), and let the worker reach that port.
4. Set `BROKER_COLLECT_URL` on the worker, for example `http://<headless service>.agentdesk-broker.svc:3129`.

An older broker refuses a grant made for collecting, and every request of that run gets a 407. To roll the broker or the worker back, unset `BROKER_COLLECT_URL` first and let live runs end, or resume them.

### Deploy the worker and the runner image together

The worker writes the "Authorized by" line on change requests; older runner images wrote it from a `gh` wrapper. Roll out the new worker and set `RUNNER_IMAGE` to the matching runner image in the same deploy: an old worker with a new image writes no line. A new worker with an old image is fine for Full runners only.

### Upgrading to the network limit

Prepare the nodes (above), then deploy in this order:

1. Run the migration.
2. Roll out the new worker with `RUNNER_IMAGE` set to the matching runner image, on **all** replicas, and wait until the old workers are gone.
3. Roll out the new API and web.

The same order holds for the upgrade to network profiles. Until the new API runs, both profiles of every runner are its old setting (on an install without the network limit, every runner is Full). After that there is no way back for the worker: one older than the network limit would run None and Limited runners open, and one older than profiles would read the old setting, which is no longer updated. This holds for images of `main` commits too.

A worker and a runner image of different gateway policy versions refuse every None or Limited start.

While an old API still serves during the roll-over:

- A network save made on it is not applied to a runner that already has profiles.
- A runner duplicated on it copies only the old setting, so the copy can be looser than its source. Save both profiles of the copy.

### Login methods

People sign in through login methods that a platform admin adds in the app (platform area, **Login methods**): GitHub, GitLab, Google, Keycloak or any OIDC provider ([ADR-0103](../adr/0103-identity-sign-in-and-orgs.md)). Nothing is set in the environment. For each method:

1. At the identity provider, create an OAuth or OIDC client and register the redirect URI `<PUBLIC_ORIGIN>/auth/callback/<slug>` (`<slug>` is the slug you give the method; it is the plugin id, or the plugin id plus `-suffix`). The form shows the plugin's own setup steps. An OIDC or Keycloak issuer must be `https`.
2. In **Login methods**, add the method with the client id, the client secret and the plugin's other fields. The client secret is stored in the secret store as `platform-login-<id>`, never in Postgres, and is write-only: the page shows only that it is set. A change applies at once on the replica that took it and within about 5 seconds on the others. No restart is needed.
3. A person needs a verified email at the provider, and an invitation (or a platform-admin entry) as for any new user. An email that already belongs to an Agent Desk user is refused until that person adds the method from their Profile.
4. The last enabled method cannot be disabled or deleted (409). Deleting a method leaves the accounts people signed in with.

On a new platform the first method is added in step 6. The step-by-step guide for each provider is listed in the [user guides](../user-guides/README.md).

### Personal access tokens for runs (GitHub and GitLab)

Runs and setup tests accept a repository (code) connection that holds a personal access token; there is no setting for it. **Security risk:** a run reads untrusted code and ticket text. With the broker on, the token stays out of the run pod, but while the run lives the agent can act with it, on the routes the broker allows, as the person who owns it ([ADR-0107](../adr/0107-run-sandbox-and-secrets.md)). Prefer a credential that is not a person's:

- **GitHub:** a GitHub App connection.
- **GitLab:** **Bot account** with a service account token or a project access token ([connect-gitlab.md](connect-gitlab.md)).

### Jira and Trello (optional)

Both are boards only (no code host). Add `jira-board` and/or `trello-board` to `PROVIDER_PLUGINS`, keeping the agent ids (`claude-agent,codex-agent,opencode-agent,gemini-cli-agent,github-copilot-cli-agent`), and restart the api and worker ([ADR-0105](../adr/0105-provider-plugins-and-connections.md)).

**Jira.** Connect with the pasted token way (site URL, email, API token). It needs no deployment config, and there is no Atlassian OAuth app or `JIRA_CLIENT_*` setting. The token's account needs "Browse users and groups" for the provider-users list. Connecting also tries to register a `comment_created` webhook. That needs Jira admin permission on the site; if it is refused the api logs it and the project keeps polling.

**Trello.**

1. There is no deployment setting for Trello. Each connection holds its own API key, API token and API secret, entered by a project admin in the Connect dialog ([connect-trello.md](connect-trello.md), [ADR-0105](../adr/0105-provider-plugins-and-connections.md)).
2. Connecting creates no webhook. A project admin creates and removes the board's webhook from **Configure webhook**; deliveries are signed with that connection's own secret.
3. Trello calls the callback with `HEAD` before it accepts a webhook, so the callback `<PUBLIC_ORIGIN>/webhooks/trello/<org>/<connection>` must be reachable from the internet.

[`.env.example`](../../.env.example) is the reference list of every key with a development value. Keep secrets in your secret store, not in the repository.

### Map provider users (after a connection exists)

A comment starts a run only when its author is mapped to an Agent Desk user. After connecting GitHub, GitLab, Jira or Trello, a project admin opens the project's **Connections** page, chooses **Provider users** in the connection's menu, and adds a mapping for each person (provider user, then Agent Desk org member). No OAuth application or per-person linking is needed ([ADR-0105](../adr/0105-provider-plugins-and-connections.md)). The env vars `GITLAB_CLIENT_ID/SECRET` and `JIRA_CLIENT_ID/SECRET` no longer exist. `TRELLO_API_KEY` and `TRELLO_API_SECRET` no longer exist either: each Trello connection holds its own ([ADR-0105](../adr/0105-provider-plugins-and-connections.md)).

## 3. Create the database roles and migrate

The migration is the api image with another command (see the comment at the end of `apps/api/Dockerfile`):

```sh
node --import tsx src/migrate.ts   # run in /app/apps/api, which is the image's working directory
```

From a checkout: `pnpm db:migrate`. It creates the roles and databases, then applies every migration as `agentdesk_owner`, and prints `migrate: done`. It is safe to run again.

## 4. Start the api, worker and web

Start the three images with the config from step 2. The api listens on port 3000 and the web image serves on port 8080. Then check the api:

```sh
curl -fsS "$API_URL/healthz"   # {"status":"ok"}: the process is up
curl -fsS "$API_URL/readyz"    # {"status":"ok"}: Postgres and Temporal answer; 503 names the one that does not
```

## 5. Seed the first platform admin

Run this one statement against the `agentdesk` database:

```sql
INSERT INTO platform_admins (email) VALUES ('ops@example.com') ON CONFLICT (email) DO NOTHING;
```

- **Role:** connect as `agentdesk_app` (`DATABASE_APP_URL`) or `agentdesk_owner` (`DATABASE_OWNER_URL`); both can insert. For example `psql "$DATABASE_OWNER_URL" -c "INSERT INTO platform_admins (email) VALUES ('ops@example.com') ON CONFLICT (email) DO NOTHING;"`.
- **Lowercase email:** write the email in lowercase with no spaces. The table refuses anything else, and it must equal the verified email the person signs in with, or they will not be an admin.
- **Audited at boot:** the insert itself writes no audit entry. At the next API start, each platform admin with no audit row gets a `platform_admin.granted` row in the platform audit log (no actor, payload source `boot-seed`), so the grant shows up after the API restarts. Grants and revokes made through `/api/platform/admins` are audited when they happen.
- It is safe to run again (`ON CONFLICT DO NOTHING`).

Check with `SELECT email, granted_at FROM platform_admins;`.

## 6. Add the first login method

A new database has no login method, so the sign-in page shows the first-run setup. It asks for a **setup code** that the api made at boot and keeps in the secret store as `platform-login-setup-code` (key `value`). The code is never logged. Read it where the api's secret store is:

```sh
# Kubernetes (KUBE_MODE=kubeconfig or incluster); the namespace is APP_NAMESPACE, default agentdesk
kubectl -n agentdesk get secret platform-login-setup-code -o jsonpath='{.data.value}' | base64 -d; echo
```

```sh
# Local stack (KUBE_MODE=fake): a file under FAKE_STATE_DIR (default .agentdesk/fake at the repo root)
cat .agentdesk/fake/secrets/platform-login-setup-code.json   # {"value":"<the code>"}
```

1. Open the web app, enter the code, then fill in the first method as described under [Login methods](#login-methods) (the redirect URI included). The code works once: creating the method deletes it, and from then on the setup routes answer 404.
2. Sign in with that method as the person seeded in step 5 (the verified email must match). No invitation is needed for a seeded email.
3. They create the organization in the web app (Create organization, at `/orgs/new`) or with `POST /api/platform/orgs`.
4. They invite the organization's owner with the platform invitation routes (`POST /api/platform/orgs/:orgId/invitations`). From then on, platform admins list, grant and revoke the role with `GET`, `POST` and `DELETE /api/platform/admins`.

**Replace the code** (lost, or you think someone saw it) while no method exists: delete the secret, then restart the api. The boot makes a new code only when no method row exists and no code is stored.

```sh
kubectl -n agentdesk delete secret platform-login-setup-code   # local stack: rm .agentdesk/fake/secrets/platform-login-setup-code.json
```

On a local stack with dev login on, the dev seed adds two methods that use the built-in fake issuer, so first-run setup does not appear there.

## Suspend and reactivate an organization

A platform admin suspends or reactivates an organization from its page under `/platform`, or with `POST /api/platform/orgs/:orgId/suspend` and `POST /api/platform/orgs/:orgId/reactivate`. Both need the `platform-org:update` permission, which only platform admins hold (an org owner gets 403). The body is `{ "reason": "<1 to 500 characters>" }`; any other key is a 400.

- The change is one transaction on the org row. Suspending an already suspended org (or reactivating an active one) answers 200, changes nothing and writes no audit row, so two admins clicking at once produce one change.
- A change writes two audit rows. The platform audit row (`platform_audit_log`, `target_org_id` set) holds the reason, with token-shaped values masked, and is the only place the reason is stored. The organization's own audit (Settings, Audit) gets an `org.suspended` or `org.reactivated` entry marked "Platform admin", with the status change and no reason. Do not put secrets in a reason.
- The org page shows the current reason, who suspended the org and when, read from the latest `org.suspended` platform audit row.
- What members see: a suspended org's members are refused (the "This organization is suspended" message and an API refusal that names the suspension). Running runs finish. On reactivation members get access back on their next request, paused runs stay paused until someone resumes them, and triggers missed while suspended start no run.
- A platform admin can still edit the name and URL of a suspended org.

## Upgrade

Deploys from before platform admins moved to the database ([ADR-0103](../adr/0103-identity-sign-in-and-orgs.md)) listed admins in `PLATFORM_ADMIN_EMAILS`. That variable is no longer read: a leftover value is ignored, grants nothing and logs no warning, and nobody is a platform admin after the upgrade. Run step 5 for each former admin before or right after you deploy. Their accounts and org access are untouched.

## Recovery

If the platform has no working admin left (no entry matches a verified account, for example after the only admin's account was removed), run step 5 again with an email that can sign in.

If nobody can sign in because no login method works (every method is disabled, or a client secret was lost), use the database. Connect as `agentdesk_app` or `agentdesk_owner`, then either turn a method back on, or remove them all and run step 6 again:

```sql
SELECT id, slug, enabled FROM platform_login_methods;
UPDATE platform_login_methods SET enabled = true, updated_at = now() WHERE slug = 'github';
-- (set updated_at too: other replicas notice a change by it)
-- or start over (then restart the api so it makes a setup code, and delete each leftover secret platform-login-<id>):
DELETE FROM platform_login_methods;
```

A method that is enabled but has no client secret or an invalid config is left out of sign-in and logged by slug and reason, so fix or replace it in **Login methods** once you can sign in. Other replicas notice the change within about 5 seconds.

## Local stack

`devbox run dev` does steps 3 to 5 for you. `migrate` runs the migrations, then `seed-dev-admin` seeds `admin@dev.local` into `platform_admins`, and the api starts only after that. The seed runs only when `AUTH_DEV_LOGIN` is `true` (the `.env.example` default); otherwise it prints that it was skipped. It also runs only against a local database (host `localhost`, `127.0.0.1` or `::1`) and skips any other host. `devbox run db-reset` wipes the database, and the next `devbox run dev` migrates and seeds it again. Runner pods use `scripts/runner-stack.sh`, which runs the same seed. See [local-dev.md](local-dev.md) §4.

## Troubleshooting

| Symptom                                                 | Cause and fix                                                                                                                        |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 403 on every `/api/platform/*` route                    | Step 5 has not run, or the seeded email differs from the signed-in user's verified email. Check `platform_admins` and re-run step 5. |
| The sign-in page asks for a setup code                  | No login method exists yet. Read the code as step 6 shows and add the first method.                                                  |
| Sign-in shows the no-invitation message                 | The seeded email differs from the provider's verified email, or the person has no invitation. Seed the exact lowercase email.        |
| The api refuses to start and names a config key         | A required key from step 2 is missing, or a production rule is broken. Fix the named key; values are never echoed.                   |
| `migrate: failed Missing required environment variable` | Set `DATABASE_ADMIN_URL`, `AGENTDESK_OWNER_PASSWORD`, `AGENTDESK_APP_PASSWORD` and `TEMPORAL_PASSWORD` for the migrate step.         |
| `/readyz` answers 503 `not ready: …`                    | The named service (`postgres` or `temporal`) is not reachable from the api.                                                          |
