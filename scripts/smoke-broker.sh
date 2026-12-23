#!/usr/bin/env bash
# Credential broker smoke check for the `images / build` CI job (ADR 0107, ADR 0113). It runs the built images the way a
# run uses them, on one docker network:
#   - the worker image as the broker (KUBE_MODE=fake, file grant backend, network alias `broker`);
#   - a fake-host container (the worker's tree, run by the runner image's node because that image has `git`): the core
#     upstream doubles (git smart HTTP and an echo host) over HTTPS. It writes its CA to the shared state dir
#     (dev-hosts/ca.crt), which the broker trusts by the same `upstreamCa` rule as local dev, and writes one grant;
#   - the runner image as the pod: its real entrypoint (RUN_MODE=setup_test) trusts the run CA, clones through the broker
#     with HTTPS_PROXY, pushes, and reads the echo host with a placeholder that the broker swaps for the real value.
# Step 2 repeats that with grants compiled from the GitHub, GitLab and Trello plugins' own podAccess, so the routes are
# the ones a run gets: the fake host also answers as github.com, api.github.com, gitlab.com and api.trello.com on
# 127.0.0.1:443 (those names are mapped to 127.0.0.1 on the shared network), and the pods run real `git` and `gh`
# (GitHub), `git` and `glab` (GitLab) and `curl` (Trello card). glab is the plugin's pinned release: this script
# downloads it from the pinned URL, checks its sha256 and hands it to the pod's installer as a local file.
# The broker, the fake host and the pod share one network namespace (the holder's), because the fake-mode broker listens
# on loopback only. The real value is only ever in a 0600 file and an env file in the state dir; this script never prints
# it, and its container logs are masked before they are shown.
# Usage: scripts/smoke-broker.sh
# Env: IMAGE_PREFIX (default agentdesk), IMAGE_TAG (default ci): the images are $IMAGE_PREFIX-worker and -runner.
set -euo pipefail

if [ "$#" -ne 0 ]; then
  echo "usage: smoke-broker.sh (no arguments; env IMAGE_PREFIX, IMAGE_TAG)" >&2
  exit 2
fi

prefix="${IMAGE_PREFIX:-agentdesk}"
tag="${IMAGE_TAG:-ci}"
worker="$prefix-worker:$tag"
runner="$prefix-runner:$tag"
suffix="$$"
net="agentdesk-smoke-broker-$suffix"
holder="smoke-broker-net-$suffix"
broker="smoke-broker-broker-$suffix"
fakehost="smoke-broker-hosts-$suffix"
pod="smoke-broker-pod-$suffix"
pod_github="smoke-broker-github-$suffix"
pod_gitlab="smoke-broker-gitlab-$suffix"
copier="smoke-broker-copy-$suffix"
tooling="smoke-broker-tool-$suffix"
containers=("$pod" "$pod_github" "$pod_gitlab" "$broker" "$fakehost" "$copier" "$tooling" "$holder")
uid="$(id -u):$(id -g)"
work="$(mktemp -d)"
state="$work/state"
mkdir -p "$state"
chmod 777 "$state"
umask 077
# The real credential the broker holds for the pod. Only files carry it; it is never echoed.
real="smoke-real-$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
real_key="smoke-key-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
real_token="smoke-token-$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
printf 'SMOKE_REAL_VALUE=%s\nSMOKE_REAL_KEY=%s\nSMOKE_REAL_TOKEN=%s\n' "$real" "$real_key" "$real_token" > "$work/hosts.env"
umask 022

cleanup() {
  local c
  for c in "${containers[@]}"; do docker rm -f "$c" > /dev/null 2>&1 || true; done
  docker network rm "$net" > /dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

# Container logs for a failure, with the real value masked.
show_logs() {
  local c
  for c in "$holder" "$fakehost" "$broker" "$pod" "$pod_github" "$pod_gitlab"; do
    echo "--- $c" >&2
    docker logs "$c" 2>&1 | sed -e "s/$real/***/g" -e "s/$real_key/***/g" -e "s/$real_token/***/g" | tail -n 60 >&2 || true
  done
}

fail() {
  echo "smoke(broker): $*" >&2
  show_logs
  exit 1
}

# wait_log CONTAINER TEXT SECONDS: waits for the container's log has the text (a fixed string).
wait_log() {
  local _
  for _ in $(seq 1 "$3"); do
    if docker logs "$1" 2>&1 | grep -qF -- "$2"; then return 0; fi
    sleep 1
  done
  return 1
}

# wait_file PATH SECONDS
wait_file() {
  local _
  for _ in $(seq 1 "$2"); do
    if [ -e "$1" ]; then return 0; fi
    sleep 1
  done
  return 1
}

# wait_health SECONDS: the broker's health listener answers 200 (checked with the runner image's curl, from inside the
# shared network namespace).
wait_health() {
  local _
  for _ in $(seq 1 "$1"); do
    if docker run --rm --network "container:$holder" --entrypoint curl "$runner" -fsS -o /dev/null http://127.0.0.1:3129/healthz 2> /dev/null; then
      return 0
    fi
    sleep 1
  done
  return 1
}

docker network create "$net" > /dev/null
# The holder owns the network namespace; the alias is how the rest of the network would name the broker.
# The provider names are mapped to loopback here (the other containers share this namespace, and /etc/hosts with it), and
# an unprivileged user may bind 443 in it: the fake host serves those names there, the way a provider does.
docker run -d --name "$holder" --network "$net" --network-alias broker --user "$uid" \
  --sysctl net.ipv4.ip_unprivileged_port_start=0 \
  --add-host github.com:127.0.0.1 --add-host api.github.com:127.0.0.1 \
  --add-host gitlab.com:127.0.0.1 --add-host api.trello.com:127.0.0.1 \
  --add-host git.smoke.test:127.0.0.1 --add-host echo.smoke.test:127.0.0.1 \
  --entrypoint sleep "$worker" 3600 > /dev/null

# The worker's tree, copied out so the runner image's node (which has git) can run the upstream doubles from it.
docker create --name "$copier" "$worker" > /dev/null
docker cp "$copier:/app" "$work/app" > /dev/null
docker rm -f "$copier" > /dev/null

hosts_js="$(
  cat << 'JS'
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { createSecureContext } from 'node:tls';
import {
  FileGrantBackend,
  GrantWriter,
  compileGrant,
  createRunCa,
  hashProxyKey,
  issueLeaf,
  newProxyKey,
  grantSecretName,
} from '@agentdesk/core';
import { githubProvider } from '/app/plugins/github-scm/src/index.ts';
import { gitlabProvider } from '/app/plugins/gitlab-scm/src/index.ts';
import { trelloProvider } from '/app/plugins/trello-tracker/src/index.ts';
import { createUpstreamCa, startDouble, startGitHttp } from '/app/packages/core/test/broker/upstream-doubles.ts';

const dir = process.env.SMOKE_STATE_DIR;
const real = process.env.SMOKE_REAL_VALUE;
const realKey = process.env.SMOKE_REAL_KEY;
const realToken = process.env.SMOKE_REAL_TOKEN;
const upstream = await createUpstreamCa();
await mkdir(join(dir, 'dev-hosts'), { recursive: true });
await writeFile(join(dir, 'dev-hosts', 'ca.crt'), upstream.ca.certPem);

// Step 1: a git host and an echo host on a loopback port, under names that resolve to 127.0.0.1 only.
const git = await startGitHttp(upstream, { password: real, hostname: 'git.smoke.test' });
const gitHost = `git.smoke.test:${git.port}`;
const echo = await startDouble(upstream, (_req, res, _body, rec) => {
  const ok = rec.headers.authorization === `Bearer ${real}`;
  res.statusCode = ok ? 200 : 401;
  res.end(ok ? 'swapped' : 'denied');
}, { hostname: 'echo.smoke.test' });
const echoHost = `echo.smoke.test:${echo.port}`;

// Step 2: the providers under their real names. Each double answers only with the real value in the slot the provider
// uses; a placeholder (or nothing) gets 401, which fails the pod's step.
const json = (res, status, body) => {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
};
const githubGit = await startGitHttp(upstream, { password: real, repoPath: 'acme/widgets', hostname: 'github.com' });
const githubApi = await startDouble(
  upstream,
  (_req, res, _body, rec) => {
    const path = rec.url.split('?')[0];
    // A public path of another repository, declared by no route: only a request sent without a credential gets 200.
    if (rec.method === 'GET' && path === '/repos/other/public/releases/latest') {
      return rec.headers.authorization === undefined ? json(res, 200, { tag_name: 'v1' }) : json(res, 401, { message: 'denied' });
    }
    if (![`Bearer ${real}`, `token ${real}`].includes(rec.headers.authorization)) return json(res, 401, { message: 'denied' });
    if (rec.method === 'GET' && path === '/repos/acme/widgets') return json(res, 200, { full_name: 'acme/widgets' });
    if (rec.method === 'POST' && path === '/repos/acme/widgets/pulls') {
      return json(res, 201, { number: 1, html_url: 'https://github.com/acme/widgets/pull/1' });
    }
    return json(res, 404, { message: 'not found' });
  },
  { hostname: 'api.github.com' },
);
const gitlabGit = await startGitHttp(upstream, {
  password: real,
  username: 'oauth2',
  repoPath: 'acme/tools/cli',
  hostname: 'gitlab.com',
});
const gitlabApi = await startDouble(
  upstream,
  (_req, res, _body, rec) => {
    if (rec.headers['private-token'] !== real) return json(res, 401, { message: '401 Unauthorized' });
    const path = rec.url.split('?')[0];
    if (rec.method === 'POST' && path === '/api/v4/projects/acme%2Ftools%2Fcli/merge_requests') {
      return json(res, 201, { iid: 1, web_url: 'https://gitlab.com/acme/tools/cli/-/merge_requests/1' });
    }
    return json(res, 404, { message: '404 Not Found' });
  },
  { hostname: 'gitlab.com' },
);
const card = await readFile('/app/plugins/trello-tracker/test/fixtures/card.json', 'utf8');
const trelloApi = await startDouble(
  upstream,
  (_req, res, _body, rec) => {
    const url = new URL(rec.url, 'https://api.trello.com');
    if (url.searchParams.get('key') !== realKey || url.searchParams.get('token') !== realToken) {
      return json(res, 401, { message: 'invalid key' });
    }
    if (rec.method === 'GET' && url.pathname === '/1/cards/12') {
      res.setHeader('content-type', 'application/json');
      res.end(card);
      return;
    }
    return json(res, 404, { message: 'not found' });
  },
  { hostname: 'api.trello.com' },
);

// One HTTPS listener on 127.0.0.1:443 for all four names: a leaf per name by SNI, then the request goes on to the double
// of that host (the more specific path first).
const targets = [
  ['github.com', '/', githubGit],
  ['api.github.com', '/', githubApi],
  ['gitlab.com', '/api/v4/', gitlabApi],
  ['gitlab.com', '/', gitlabGit],
  ['api.trello.com', '/', trelloApi],
];
const contexts = new Map();
for (const name of new Set(targets.map((t) => t[0]))) {
  const leaf = await issueLeaf(upstream.ca, name, { clock: { now: () => new Date() } });
  contexts.set(name, createSecureContext({ key: leaf.keyPem, cert: leaf.certPem }));
}
const front = createHttpsServer(
  { SNICallback: (name, cb) => cb(null, contexts.get(name)) },
  (req, res) => {
    const host = String(req.headers.host ?? '').split(':')[0];
    const url = req.url ?? '/';
    const target = targets.find((t) => t[0] === host && url.startsWith(t[1]));
    if (!target) {
      res.statusCode = 502;
      res.end();
      return;
    }
    const up = httpsRequest(
      { host: '127.0.0.1', port: target[2].port, servername: host, method: req.method, path: url, headers: req.headers, ca: upstream.ca.certPem },
      (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      },
    );
    up.on('error', () => {
      res.statusCode = 502;
      res.end();
    });
    req.pipe(up);
  },
);
await new Promise((resolve, reject) => {
  front.once('error', reject);
  front.listen(443, '127.0.0.1', resolve);
});

// A grant for one pod, written where the broker reads it; the pod's env file and run CA go next to it.
async function podGrant(label, parts, run, podEnv) {
  const compiled = compileGrant({ parts, run });
  const orgId = randomUUID();
  const runId = randomUUID();
  const proxyKey = newProxyKey();
  const ca = await createRunCa({ clock: { now: () => new Date() }, validForMs: 3_600_000 });
  await new GrantWriter(new FileGrantBackend(join(dir, 'grants'), 'agentdesk-broker')).write({
    version: 1,
    orgId,
    projectId: randomUUID(),
    subject: 'run',
    subjectId: runId,
    routes: compiled.routes,
    values: compiled.values,
    placeholders: compiled.placeholders,
    proxyKeySha256: hashProxyKey(proxyKey),
    ca,
    createdAt: new Date().toISOString(),
  });
  const proxy = `http://${grantSecretName(orgId, 'run', runId)}:${proxyKey}@127.0.0.1:3128`;
  await writeFile(join(dir, `run-ca${label && "-"}${label}.crt`), ca.certPem);
  const env = Object.fromEntries(compiled.env.map((e) => [e.name, e.value]));
  const lines = [`HTTPS_PROXY=${proxy}`, `https_proxy=${proxy}`, ...Object.entries({ ...env, ...podEnv(env) }).map(([k, v]) => `${k}=${v}`), ''];
  await writeFile(join(dir, `pod${label && "-"}${label}.env`), lines.join('\n'), { mode: 0o600 });
}

// Step 1: the hand-written grant for the doubles above.
const access = {
  credentials: [{ id: 'token', value: real }],
  routes: [
    {
      credentialId: 'token',
      hosts: [gitHost],
      methods: ['GET', 'POST'],
      paths: ['/repo.git', '/repo.git/**'],
      attach: { kind: 'basic', username: 'x-access-token' },
    },
    {
      credentialId: 'token',
      hosts: [echoHost],
      methods: ['GET'],
      paths: ['/echo'],
      attach: { kind: 'header', name: 'Authorization', prefix: 'Bearer ' },
    },
  ],
  env: [{ name: 'BROKER_SMOKE_TOKEN', credentialId: 'token' }],
};
await podGrant('', [{ partKey: 'code', access }], { repoPath: null, ticketRef: null, boardPath: null }, (env) => ({
  REPO_CLONE_URL: `https://x-access-token:${env.BROKER_SMOKE_TOKEN}@${gitHost}/repo.git`,
  SMOKE_ECHO_URL: `https://${echoHost}/echo`,
}));

// Step 2: what each plugin's podAccess declares for a run. GitHub (code) and Trello (board) in one pod, GitLab in another.
const deps = {
  config: {},
  fetch: () => Promise.reject(new Error('no network')),
  now: () => new Date(),
  publicOrigin: 'https://desk.test',
  log: { warn: () => undefined },
};
const ctx = { connectionId: 'c1', externalId: '1', config: {}, credential: {} };
const boardCtx = { ...ctx, credential: { apiKey: realKey, token: realToken } };
const githubRun = { repoPath: 'acme/widgets', ticketRef: '12', boardPath: '5f1a2b3c4d5e6f7a8b9c0d1e' };
const gitlabRun = { repoPath: 'acme/tools/cli', ticketRef: null, boardPath: null };
const githubAccess = await githubProvider.create(deps).code?.podAccess?.(ctx, { run: githubRun, workspaceToken: real });
const trelloAccess = await trelloProvider.create(deps).board?.podAccess?.(boardCtx, { run: githubRun });
const gitlabAccess = await gitlabProvider.create(deps).code?.podAccess?.(ctx, { run: gitlabRun, workspaceToken: real });
if (!githubAccess || !trelloAccess || !gitlabAccess) throw new Error('a plugin declared no pod access');
await podGrant(
  'github',
  [
    { partKey: 'code', access: githubAccess },
    { partKey: 'board', access: trelloAccess },
  ],
  githubRun,
  (env) => ({ REPO_CLONE_URL: `https://x:${env.GH_TOKEN}@github.com/acme/widgets.git` }),
);
await podGrant('gitlab', [{ partKey: 'code', access: gitlabAccess }], gitlabRun, (env) => ({
  REPO_CLONE_URL: `https://x:${env.GITLAB_TOKEN}@gitlab.com/acme/tools/cli.git`,
}));
await writeFile(join(dir, 'ready'), 'ok');
JS
)"

# The pinned glab: its tool entry, URL and sha256 are the GitLab plugin's (runner-tools.ts), read by the same runner node.
tool_js='
import { glabRunnerTool } from "/app/plugins/gitlab-scm/src/runner-tools.ts";
const a = glabRunnerTool.artifacts.find((x) => x.arch === process.env.SMOKE_ARCH);
if (!a) throw new Error("no glab artifact for this architecture");
console.log(JSON.stringify([glabRunnerTool]));
console.log(a.url);
console.log(a.sha256);
'

# The pods' setup scripts: push to the cloned repo, then the provider's CLI through the broker. `gh pr create` and
# `glab mr create` read more of the API (GraphQL, user, branches) than the plugins' podAccess allows, so the pull and merge
# requests are created with the CLIs' REST calls, which are the routes the plugins declare.
pod_setup='git commit -q --allow-empty -m smoke && git push -q origin HEAD:refs/heads/smoke-push && echo "smoke: push ok"
body="$(curl -fsS -H "Authorization: Bearer $BROKER_SMOKE_TOKEN" "$SMOKE_ECHO_URL")" && echo "smoke: curl $body"'
pod_setup_github='git commit -q --allow-empty -m smoke && git push -q origin HEAD:refs/heads/smoke-push && echo "smoke: github push ok"
pr="$(gh api -X POST repos/acme/widgets/pulls -f title=smoke -f head=smoke-push -f base=main --jq .html_url)" && echo "smoke: gh pr $pr"
pub="$(gh api repos/other/public/releases/latest --jq .tag_name)" && echo "smoke: gh public $pub"
card="$(curl -fsS "https://api.trello.com/1/cards/12?key=$TRELLO_API_KEY&token=$TRELLO_TOKEN")" && case "$card" in *"Fix login"*) echo "smoke: trello card ok" ;; esac'
pod_setup_gitlab='git commit -q --allow-empty -m smoke && git push -q origin HEAD:refs/heads/smoke-push && echo "smoke: gitlab push ok"
mr="$(glab api projects/acme%2Ftools%2Fcli/merge_requests -X POST -f source_branch=smoke-push -f target_branch=main -f title=smoke)" && case "$mr" in *"\"iid\":1"*) echo "smoke: glab mr ok" ;; esac'

# 0. The pinned glab, fetched and checked here before any pod gets it.
case "$(uname -m)" in
  x86_64 | amd64) arch=amd64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) fail "no pinned glab for architecture $(uname -m)" ;;
esac
docker run --name "$tooling" --user "$uid" --read-only --tmpfs /tmp:rw,mode=1777,size=64m -v "$work/app:/app:ro" -e HOME=/tmp \
  -e SMOKE_ARCH="$arch" -w /app/apps/worker --entrypoint node "$runner" --import tsx --input-type=module -e "$tool_js" > "$work/glab.txt" ||
  fail "could not read the pinned glab from the GitLab plugin"
glab_json="$(sed -n 1p "$work/glab.txt")"
glab_url="$(sed -n 2p "$work/glab.txt")"
glab_sha="$(sed -n 3p "$work/glab.txt")"
glab_file="$(basename "$glab_url")"
mkdir -p "$state/tools"
chmod 755 "$state/tools"
curl -fsSL -o "$state/tools/$glab_file" "$glab_url" || fail "the pinned glab download failed"
(cd "$state/tools" && printf '%s  %s\n' "$glab_sha" "$glab_file" | sha256sum -c - > /dev/null 2>&1) ||
  fail "the downloaded glab does not match its pinned sha256; it is not installed"
chmod 644 "$state/tools/$glab_file"

# 1. The fake hosts: the doubles, the dev CA for the broker, and the grants.
docker run -d --name "$fakehost" --network "container:$holder" --user "$uid" --read-only --tmpfs /tmp:rw,mode=1777,size=256m \
  -v "$state:/state" -v "$work/app:/app:ro" -e HOME=/tmp -e SMOKE_STATE_DIR=/state --env-file "$work/hosts.env" \
  -w /app/apps/worker --entrypoint node "$runner" --import tsx --input-type=module -e "$hosts_js" > /dev/null
wait_file "$state/ready" 90 || fail "the fake hosts did not come up within 90s"
printf 'AGENTDESK_RUNNER_TOOLS=%s\n' "$glab_json" >> "$state/pod-gitlab.env"

# 2. The broker, after the CA exists: it reads the dev CA at start.
docker run -d --name "$broker" --network "container:$holder" --user "$uid" --read-only --tmpfs /tmp:rw,mode=1777,size=256m \
  -v "$state:/state" -e HOME=/tmp -e NODE_ENV=development -e KUBE_MODE=fake -e RUN_CREDENTIAL_BROKER=on \
  -e FAKE_STATE_DIR=/state -e PROVIDER_PLUGINS=fake-code,fake-board -e RUN_EGRESS_ALLOW_CIDRS=127.0.0.0/8,::1/128 \
  -e PUBLIC_ORIGIN=http://localhost:5173 -e DATABASE_APP_URL=x -e DATABASE_OWNER_URL=x -e DATABASE_ADMIN_URL=x \
  -e TEMPORAL_ADDRESS=x -e TEMPORAL_NAMESPACE=default -e BETTER_AUTH_SECRET=smoke-test-secret-smoke-test-secret \
  -e RUNNER_IMAGE=smoke-runner "$worker" node --import tsx src/broker-main.ts > /dev/null
wait_health 60 || fail "the broker's /healthz did not answer 200 within 60s"

# 3. The pods: the real entrypoint as a setup test, with the run CA mounted where the job mounts it. Step 1 first.
docker run -d --name "$pod" --network "container:$holder" --read-only --tmpfs /tmp:rw,mode=1777,size=512m \
  --tmpfs /run/agentdesk:rw,mode=1777,size=8m -v "$state/run-ca.crt:/run/agentdesk/broker-ca.crt:ro" \
  --env-file "$state/pod.env" -e HOME=/tmp/home -e AGENTDESK_REPO_DIR=/tmp/repo -e RUN_MODE=setup_test \
  -e SETUP_SCRIPT="$pod_setup" "$runner" > /dev/null

wait_log "$pod" 'agentdesk: checkout' 90 || fail "git clone through the broker did not finish within 90s"
wait_log "$pod" 'smoke: push ok' 90 || fail "git push through the broker did not succeed within 90s"
wait_log "$pod" 'smoke: curl swapped' 60 || fail "the curl swap through the broker did not succeed within 60s"

# Step 2, GitHub and Trello: git, gh and curl with the plugins' grants.
docker run -d --name "$pod_github" --network "container:$holder" --read-only --tmpfs /tmp:rw,mode=1777,size=512m \
  --tmpfs /run/agentdesk:rw,mode=1777,size=8m -v "$state/run-ca-github.crt:/run/agentdesk/broker-ca.crt:ro" \
  --env-file "$state/pod-github.env" -e HOME=/tmp/home -e AGENTDESK_REPO_DIR=/tmp/repo -e RUN_MODE=setup_test \
  -e GH_PROMPT_DISABLED=1 -e GH_NO_UPDATE_NOTIFIER=1 -e SETUP_SCRIPT="$pod_setup_github" "$runner" > /dev/null

wait_log "$pod_github" 'smoke: github push ok' 90 || fail "git clone and push to GitHub through the broker did not succeed within 90s"
wait_log "$pod_github" 'smoke: gh pr https://github.com/acme/widgets/pull/1' 60 || fail "gh api (pull request) through the broker did not succeed within 60s"
wait_log "$pod_github" 'smoke: gh public v1' 60 || fail "gh api (a public path of another repository, sent without a credential) through the broker did not succeed within 60s"
wait_log "$pod_github" 'smoke: trello card ok' 60 || fail "the Trello card read through the broker did not succeed within 60s"

# Step 2, GitLab: git and the pinned glab with the plugin's grant (glab comes from the checked download).
docker run -d --name "$pod_gitlab" --network "container:$holder" --read-only --tmpfs /tmp:rw,mode=1777,size=512m \
  --tmpfs /run/agentdesk:rw,mode=1777,size=8m -v "$state/run-ca-gitlab.crt:/run/agentdesk/broker-ca.crt:ro" \
  -v "$state/tools:/tools:ro" --env-file "$state/pod-gitlab.env" -e AGENTDESK_TOOLS_LOCAL_DIR=/tools \
  -e HOME=/tmp/home -e AGENTDESK_REPO_DIR=/tmp/repo -e RUN_MODE=setup_test -e GLAB_CHECK_UPDATE=false -e NO_PROMPT=1 \
  -e SETUP_SCRIPT="$pod_setup_gitlab" "$runner" > /dev/null

wait_log "$pod_gitlab" 'smoke: gitlab push ok' 90 || fail "git clone and push to GitLab through the broker did not succeed within 90s"
wait_log "$pod_gitlab" 'smoke: glab mr ok' 90 || fail "glab through the broker did not succeed within 90s"

# The pods only ever held placeholders: no real value is in any log of a pod or the broker.
for c in "$pod" "$pod_github" "$pod_gitlab" "$broker"; do
  if docker logs "$c" 2>&1 | grep -qF -- "$real"; then fail "the real value reached the log of $c"; fi
  if docker logs "$c" 2>&1 | grep -qF -- "$real_key"; then fail "the real Trello key reached the log of $c"; fi
  if docker logs "$c" 2>&1 | grep -qF -- "$real_token"; then fail "the real Trello token reached the log of $c"; fi
done

echo "smoke(broker): ok"
