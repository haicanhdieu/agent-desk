#!/usr/bin/env bash
# Credential broker smoke check for the `images / build` CI job (ADR 0107, ADR 0113). It runs the built images the way a
# run uses them, on one docker network:
#   - the worker image as the broker (KUBE_MODE=fake, file grant backend, network alias `broker`);
#   - a fake-host container (the worker's tree, run by the runner image's node because that image has `git`): the core
#     upstream doubles (git smart HTTP and an echo host) over HTTPS. It writes its CA to the shared state dir
#     (dev-hosts/ca.crt), which the broker trusts by the same `upstreamCa` rule as local dev, and writes one grant;
#   - the runner image as the pod: its real entrypoint (RUN_MODE=setup_test) trusts the run CA, clones through the broker
#     with HTTPS_PROXY, pushes, and reads the echo host with a placeholder that the broker swaps for the real value.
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
copier="smoke-broker-copy-$suffix"
containers=("$pod" "$broker" "$fakehost" "$copier" "$holder")
uid="$(id -u):$(id -g)"
work="$(mktemp -d)"
state="$work/state"
mkdir -p "$state"
chmod 777 "$state"
umask 077
# The real credential the broker holds for the pod. Only files carry it; it is never echoed.
real="smoke-real-$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
printf 'SMOKE_REAL_VALUE=%s\n' "$real" > "$work/hosts.env"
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
  for c in "$holder" "$fakehost" "$broker" "$pod"; do
    echo "--- $c" >&2
    docker logs "$c" 2>&1 | sed "s/$real/***/g" | tail -n 60 >&2 || true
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
docker run -d --name "$holder" --network "$net" --network-alias broker --user "$uid" --entrypoint sleep "$worker" 3600 > /dev/null

# The worker's tree, copied out so the runner image's node (which has git) can run the upstream doubles from it.
docker create --name "$copier" "$worker" > /dev/null
docker cp "$copier:/app" "$work/app" > /dev/null
docker rm -f "$copier" > /dev/null

hosts_js="$(
  cat << 'JS'
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  FileGrantBackend,
  GrantWriter,
  compileGrant,
  createRunCa,
  hashProxyKey,
  newProxyKey,
  grantSecretName,
} from '@agentdesk/core';
import { createUpstreamCa, startDouble, startGitHttp } from '/app/packages/core/test/broker/upstream-doubles.ts';

const dir = process.env.SMOKE_STATE_DIR;
const real = process.env.SMOKE_REAL_VALUE;
const upstream = await createUpstreamCa();
await mkdir(join(dir, 'dev-hosts'), { recursive: true });
await writeFile(join(dir, 'dev-hosts', 'ca.crt'), upstream.ca.certPem);

const git = await startGitHttp(upstream, { password: real });
const echo = await startDouble(upstream, (_req, res, _body, rec) => {
  const ok = rec.headers.authorization === `Bearer ${real}`;
  res.statusCode = ok ? 200 : 401;
  res.end(ok ? 'swapped' : 'denied');
});

const access = {
  credentials: [{ id: 'token', value: real }],
  routes: [
    {
      credentialId: 'token',
      hosts: [git.host],
      methods: ['GET', 'POST'],
      paths: ['/repo.git', '/repo.git/**'],
      attach: { kind: 'basic', username: 'x-access-token' },
    },
    {
      credentialId: 'token',
      hosts: [echo.host],
      methods: ['GET'],
      paths: ['/'],
      attach: { kind: 'header', name: 'Authorization', prefix: 'Bearer' },
    },
  ],
  env: [{ name: 'BROKER_SMOKE_TOKEN', credentialId: 'token' }],
};
const run = { repoPath: null, ticketRef: null, boardPath: null };
const compiled = compileGrant({ parts: [{ partKey: 'code', access }], run });
const placeholder = compiled.env[0].value;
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
const name = grantSecretName(orgId, 'run', runId);
const proxy = `http://${name}:${proxyKey}@127.0.0.1:3128`;
await writeFile(join(dir, 'run-ca.crt'), ca.certPem);
await writeFile(
  join(dir, 'pod.env'),
  [
    `HTTPS_PROXY=${proxy}`,
    `https_proxy=${proxy}`,
    `BROKER_SMOKE_TOKEN=${placeholder}`,
    `REPO_CLONE_URL=https://x-access-token:${placeholder}@${git.host}/repo.git`,
    `SMOKE_ECHO_URL=https://${echo.host}/`,
    '',
  ].join('\n'),
  { mode: 0o600 },
);
await writeFile(join(dir, 'ready'), 'ok');
JS
)"

# The pod's setup script: push to the cloned repo and read the echo host, both through the broker.
pod_setup='git commit -q --allow-empty -m smoke && git push -q origin HEAD:refs/heads/smoke-push && echo "smoke: push ok"
body="$(curl -fsS -H "Authorization: Bearer $BROKER_SMOKE_TOKEN" "$SMOKE_ECHO_URL")" && echo "smoke: curl $body"'

# 1. The fake hosts: the doubles, the dev CA for the broker, and the grant.
docker run -d --name "$fakehost" --network "container:$holder" --user "$uid" --read-only --tmpfs /tmp:rw,mode=1777,size=256m \
  -v "$state:/state" -v "$work/app:/app:ro" -e HOME=/tmp -e SMOKE_STATE_DIR=/state --env-file "$work/hosts.env" \
  -w /app/apps/worker --entrypoint node "$runner" --import tsx --input-type=module -e "$hosts_js" > /dev/null
wait_file "$state/ready" 90 || fail "the fake hosts did not come up within 90s"

# 2. The broker, after the CA exists: it reads the dev CA at start.
docker run -d --name "$broker" --network "container:$holder" --user "$uid" --read-only --tmpfs /tmp:rw,mode=1777,size=256m \
  -v "$state:/state" -e HOME=/tmp -e NODE_ENV=development -e KUBE_MODE=fake -e RUN_CREDENTIAL_BROKER=on \
  -e FAKE_STATE_DIR=/state -e PROVIDER_PLUGINS=fake-code,fake-board -e RUN_EGRESS_ALLOW_CIDRS=127.0.0.0/8,::1/128 \
  -e PUBLIC_ORIGIN=http://localhost:5173 -e DATABASE_APP_URL=x -e DATABASE_OWNER_URL=x -e DATABASE_ADMIN_URL=x \
  -e TEMPORAL_ADDRESS=x -e TEMPORAL_NAMESPACE=default -e BETTER_AUTH_SECRET=smoke-test-secret-smoke-test-secret \
  -e RUNNER_IMAGE=smoke-runner "$worker" node --import tsx src/broker-main.ts > /dev/null
wait_health 60 || fail "the broker's /healthz did not answer 200 within 60s"

# 3. The pod: the real entrypoint as a setup test, with the run CA mounted where the job mounts it.
docker run -d --name "$pod" --network "container:$holder" --read-only --tmpfs /tmp:rw,mode=1777,size=512m \
  --tmpfs /run/agentdesk:rw,mode=1777,size=8m -v "$state/run-ca.crt:/run/agentdesk/broker-ca.crt:ro" \
  --env-file "$state/pod.env" -e HOME=/tmp/home -e AGENTDESK_REPO_DIR=/tmp/repo -e RUN_MODE=setup_test \
  -e SETUP_SCRIPT="$pod_setup" "$runner" > /dev/null

wait_log "$pod" 'agentdesk: checkout' 90 || fail "git clone through the broker did not finish within 90s"
wait_log "$pod" 'smoke: push ok' 90 || fail "git push through the broker did not succeed within 90s"
wait_log "$pod" 'smoke: curl swapped' 60 || fail "the curl swap through the broker did not succeed within 60s"

# The pod only ever held the placeholder: the real value is in no log of the pod or the broker.
for c in "$pod" "$broker"; do
  if docker logs "$c" 2>&1 | grep -qF -- "$real"; then fail "the real value reached the log of $c"; fi
done

echo "smoke(broker): ok"
