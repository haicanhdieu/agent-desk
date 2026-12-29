# Connect a real GitHub App locally (optional)

Use a real GitHub repo instead of the fake provider while developing. Most work doesn't need this; the fake provider covers every flow ([local-dev.md](local-dev.md)).

**Applies to:** testing the GitHub adapter end to end on your laptop. _(Once backend lands.)_

The step-by-step guides for project admins are [Connect GitHub with a GitHub App](../../plugins/github-scm/docs/user-guides/connect-github-app.md) and [Connect GitHub with a personal access token](../../plugins/github-scm/docs/user-guides/connect-github-token.md).

## 1. Create a GitHub App (once, on your own account)

GitHub → Settings → Developer settings → GitHub Apps → **New GitHub App**:

| Field                     | Value                                                                                                                                                                        |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Homepage URL              | `http://localhost:5173`                                                                                                                                                      |
| Callback URL              | `http://localhost:5173/auth/callback/github`                                                                                                                                 |
| Callback URL (connect)    | `http://localhost:5173/api/connections/github/callback`. Add it beside the sign-in one when you enter a client id and secret (section 2).                                    |
| Setup URL (post-install)  | Optional: `http://localhost:5173/api/connections/github/callback`. Without it GitHub leaves you on its page after the install, and Agent Desk finds the installation itself. |
| Webhook                   | **Off**. GitHub can't reach localhost, so use **Polling** mode. Agent Desk creates no webhook at GitHub; set one up by hand on a deployment (end of section 2).              |
| Repository permissions    | Contents: read & write; Issues: read & write; Pull requests: read & write; Metadata: read                                                                                    |
| Account permissions       | **Email addresses: read-only** (sign-in fails with `email_not_found` without it)                                                                                             |
| Organization permissions  | **Members: read-only** (without it, org installs are not auto-linked)                                                                                                        |
| Where can it be installed | Only on this account                                                                                                                                                         |

Then generate a **private key** (`.pem`). A client secret is optional.

## 2. Connect it to a project

There is no `.env` step: the four deployment keys (`GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`) are gone, and each project connects its own App ([ADR-0105](../adr/0105-provider-plugins-and-connections.md)). "Sign in with GitHub" is not part of this App's connection: a platform admin adds it as a GitHub login method ([platform-setup.md](platform-setup.md), [ADR-0103](../adr/0103-identity-sign-in-and-orgs.md)).

1. Open the project, then **Connections**, and choose GitHub.
2. Enter the **App ID**, the **App slug** and the `.pem` private key file. The client id and client secret are optional. There is no webhook field: the webhook is set up afterwards with **Configure webhook**, and only if GitHub can reach Agent Desk.
3. GitHub opens in a new tab. Install the App there on a **throwaway test repo**: a run can push to it. Keep the Agent Desk page open; it connects by itself when the App is installed. If an owner has to approve the install, it waits for that too.

If the App is already installed, there is no install step: Agent Desk connects to that installation, or asks which account when there are several. With a client id and secret it goes through GitHub's authorization page first, so add `http://localhost:5173/api/connections/github/callback` to the App's **Callback URL** list, or leave both fields empty.

Never commit the key or paste it into issues, PRs or agent prompts ([security.md](../conventions/security.md)).

## 3. Use it

1. In the project's **Sources** page, select **Choose repository** (or **Edit** on the Repository block), pick the GitHub connection and the test repo, then **Save repository**.
2. Create the project in **Polling** mode, at the minimum interval.
3. Comment `/code-review` on an issue or PR in that repo. The run starts on the next poll.

With `KUBE_MODE=fake`, the "agent" is still the scripted fake. For real Claude Code, see section 4.

If a connection shows it needs reconnect (for example one made before this change with the shared App), use **Reconnect** on the project's Connections page and enter the project's own App.

## 4. Real Claude runs (local k3s)

1. **Rootful Podman.** k3s needs cpuset cgroups, so a rootless Podman machine fails with `failed to find cpuset cgroup (v2)`. Run `podman machine stop && podman machine set --rootful && podman machine start`. The rootful store has its own images and volumes; switching back restores the old ones.
2. **Runner image.** The image builds from an assembled context, not from `images/runner` alone (the Dockerfile copies `plugins/*-agent/runner`): `ctx=$(mktemp -d) && node scripts/runner-context.mjs "$ctx" && podman build -t agentdesk-runner:dev "$ctx"`. Or run `devbox run runner-image`, which builds and imports it for you.
3. **Cluster.**

```sh
podman run -d --name agentdesk-k3s --privileged --memory 8g --memory-swap 8g --restart unless-stopped \
  -p 127.0.0.1:16443:6443 -v agentdesk-k3s-state:/var/lib/rancher/k3s \
  docker.io/rancher/k3s:v1.33.5-k3s1 server --disable=metrics-server,servicelb,traefik --tls-san=127.0.0.1
podman exec agentdesk-k3s cat /etc/rancher/k3s/k3s.yaml | sed 's#https://127.0.0.1:6443#https://127.0.0.1:16443#' > ~/.kube/agentdesk-local.yaml
chmod 600 ~/.kube/agentdesk-local.yaml
export KUBECONFIG=~/.kube/agentdesk-local.yaml
kubectl create namespace agentdesk-runs   # run Jobs and per-run Secrets
kubectl create namespace agentdesk        # stored agent credentials (APP_NAMESPACE)
podman tag localhost/agentdesk-runner:dev docker.io/library/agentdesk-runner:dev
podman save docker.io/library/agentdesk-runner:dev | podman exec -i agentdesk-k3s ctr -n k8s.io images import -
```

**Sizing (local, 12 GiB Podman machine).** `--memory` caps the whole k3s container: the run pod, CoreDNS, kubelet and containerd all share it. A cap equal to the run pod limit (`RUN_POD_MEMORY_LIMIT`, default `2Gi`) leaves nothing for the rest; the kernel then OOM-kills CoreDNS first, so new runs fail with `Could not resolve host`, and exec/terminal attach into a busy pod stops answering. Use `cluster = ~1 GiB system + one run pod limit + slack`, so **8g** for one run at a time. The rest of the machine (Postgres, Temporal, the VM) needs about 3 to 4 GiB, so do not go above 8g on 12 GiB. The cap is fixed when the container is created, so to change it you recreate the container. Keep the `agentdesk-k3s-state` volume (the runner image and run volumes live in it), and keep the **same hostname and IP**: k3s names the node after the container hostname, run volumes are pinned to that node name, and the node keeps the IP it first registered. A plain `podman rm` and `podman run` gives a new hostname and IP: paused runs then cannot resume (their volumes belong to the old node name), and with the old hostname but a new IP k3s crash-loops with `failed to find interface with specified node ip`. Read both values with `kubectl get nodes -o wide` (the name and `INTERNAL-IP`) and pass them back: `podman stop agentdesk-k3s && podman rm agentdesk-k3s`, then re-run the command above with `--hostname <node name> --ip <INTERNAL-IP>` added (the default `podman` network allows a fixed `--ip`). The runner image needs no re-import after this.

**Other environments (QA, prod).** No cap is defined yet. For reference only, the minimums that held in local use:

| Level                     | Minimum                                                                 | Why                                                                                                                                             |
| ------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Run pod memory limit      | 2 GiB                                                                   | Default. Needs the caps in `scripts/runner-env.sh`; the heaviest step, `pnpm test`, peaked at 2.9 GiB uncapped ([runner-pod.md](runner-pod.md)) |
| Cluster (k3s node) memory | ~1 GiB system + 2 GiB per concurrent run (3 GiB for one, 5 GiB for two) | Runs burst to their limit; the system part keeps CoreDNS and kubelet alive                                                                      |
| VM / host memory          | Cluster + 3 to 4 GiB (12 GiB for the 8g local cluster)                  | Postgres, Temporal, the VM kernel and the API/worker if co-hosted                                                                               |

4. **`.env`:** `KUBE_MODE=kubeconfig`, `KUBECONFIG=<absolute path of ~/.kube/agentdesk-local.yaml>`, `RUNNER_IMAGE=agentdesk-runner:dev`. Restart the stack.
5. Add the agent credential (OAuth token or API key) in the UI, never in chat or Git.

**Always point `KUBECONFIG` at the dedicated file.** If it is empty, the client may use your current kubectl context, which can be a shared or production cluster. Runs execute untrusted repo code with `bypassPermissions`.

`devbox run dev` rebuilds and re-imports the runner image on its own when `images/runner` or a `plugins/*-agent/runner` folder changed (`devbox run runner-image` does it by hand). Running pods keep the old image; start a new run to use the new one.

## 5. Clean up

Uninstall the App from the test repo when you're done. If the private key or a secret was exposed anywhere, follow [incident-response.md](incident-response.md).

### Webhook (optional, deployed Agent Desk only)

A new GitHub connection starts with the webhook **not ready**, and Agent Desk never creates a webhook at GitHub ([ADR-0106](../adr/0106-ticket-intake-and-triggers.md)). On a laptop keep **Polling**. On a deployment GitHub can reach:

1. On **Connections**, open the `...` menu of the GitHub connection and choose **Configure webhook** (needs `connection:create`).
2. Copy the **Webhook URL**, the **Content type** (`application/json`: GitHub defaults to form encoding, which Agent Desk drops without an error) and the events shown into the App's webhook settings at GitHub, and set the same secret there (type one of at least 16 characters, or select **Generate**, then **Copy**). Select **Save**.
3. The connection is now ready and **Webhook** can be picked: on **Sources**, select **Edit** on the Repository or Board block. Each side has its own trigger mode. Saving a new secret replaces the old one, so update GitHub too.
