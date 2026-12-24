#!/usr/bin/env bash
# The credential broker gate (ADR 0107, ADR 0113): the `images / build` CI job and the release run it. It uses the
# built images the way a run does, on one docker network with no route out:
#   - the worker image as the broker (KUBE_MODE=fake, file grant backend, network alias `broker`);
#   - fake hosts under the real host names on 127.0.0.1:443 (the worker's tree, run by the runner image's node, which
#     has git);
#   - the runner image as the pod, with its real entrypoint, one per case.
# What each plugin must prove is its `plugins/<id>/gate/spec.ts`; the rules are scripts/broker-gate/check.ts. This
# script only runs the containers. Container logs are shown only with the specs' credential values masked.
# Usage: scripts/smoke-broker.sh
# Env: IMAGE_PREFIX (default agentdesk), IMAGE_TAG (default ci): the images are $IMAGE_PREFIX-worker and -runner.
#      GATE_ONLY (a plugin folder) runs that plugin's cases only.
set -euo pipefail

if [ "$#" -ne 0 ]; then
  echo "usage: smoke-broker.sh (no arguments; env IMAGE_PREFIX, IMAGE_TAG, GATE_ONLY)" >&2
  exit 2
fi

here="$(cd "$(dirname "$0")" && pwd)"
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
# The workspace volumes of the agent cases, made below.
volumes=()
uid="$(id -u):$(id -g)"
work="$(mktemp -d)"
state="$work/state"
mkdir -p "$state"
chmod 777 "$state"
umask 022
passed=0

# Success is only ever the flag set after the check: an older bash can exit 0 from a failed script through this trap.
cleanup() {
  local rc=$? c
  for c in "${containers[@]}"; do docker rm -f "$c" > /dev/null 2>&1 || true; done
  for v in ${volumes[@]+"${volumes[@]}"}; do docker volume rm -f "$v" > /dev/null 2>&1 || true; done
  docker network rm "$net" > /dev/null 2>&1 || true
  rm -rf "$work"
  [ "$passed" = 1 ] || exit "$((rc == 0 ? 1 : rc))"
}
trap cleanup EXIT

# The gate's Node side (scripts/broker-gate/main.ts), in the runner image with no network.
gate_main() {
  docker run --rm -i --network none --user "$uid" --read-only --tmpfs /tmp:rw,mode=1777,size=256m \
    -v "$work/app:/app:ro" -v "$state:/state" -e HOME=/tmp -e GATE_STATE_DIR=/state -e "GATE_ONLY=${GATE_ONLY:-}" \
    -w /app/apps/worker --entrypoint node "$runner" --import tsx /app/scripts/broker-gate/main.ts "$@"
}

# Container logs for a failure, masked.
show_logs() {
  local c
  for c in "$fakehost" "$broker" "$pod"; do
    echo "--- $c" >&2
    docker logs "$c" 2>&1 | gate_main mask | tail -n 60 >&2 || true
  done
}

fail() {
  echo "smoke(broker): $*" >&2
  show_logs
  exit 1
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

# wait_setup SECONDS: the pod's setup script has ended (or the pod has).
wait_setup() {
  local _
  for _ in $(seq 1 "$1"); do
    if docker logs "$pod" 2>&1 | grep -qE '^agentdesk: setup (passed|failed|timed out)'; then return 0; fi
    if [ "$(docker inspect "$pod" --format '{{.State.Running}}')" != true ]; then return 0; fi
    sleep 1
  done
  return 1
}

# wait_turn SECONDS: the agent has declared its turn done, or cannot any more. A turn that never ends is left to the
# gate's rules, which name the plugin, case and command.
wait_turn() {
  local _
  for _ in $(seq 1 "$1"); do
    if docker logs "$pod" 2>&1 | grep -qE '^agentdesk: state done declared|^agentdesk: state needs_input'; then return 0; fi
    if [ "$(docker inspect "$pod" --format '{{.State.Running}}')" != true ]; then return 0; fi
    sleep 1
  done
  return 1
}

# The worker's tree with the gate's own files, so the runner image's node can run them.
docker create --name "$copier" "$worker" > /dev/null
docker cp "$copier:/app" "$work/app" > /dev/null
docker rm -f "$copier" > /dev/null
mkdir -p "$work/app/scripts"
cp -R "$here/broker-gate" "$work/app/scripts/broker-gate"

gate_main plan > "$work/hosts.txt" || fail "could not read the gate specs"
add_hosts=()
while IFS= read -r host; do
  add_hosts+=(--add-host "$host:127.0.0.1")
done < "$work/hosts.txt"

# The pinned glab: its URL and sha256 are the GitLab plugin's (runner-tools.ts). Fetched and checked here, before any
# pod and on the host, because the gate's network has no route out.
tool_js='
import { glabRunnerTool } from "/app/plugins/gitlab-scm/src/runner-tools.ts";
const a = glabRunnerTool.artifacts.find((x) => x.arch === process.env.SMOKE_ARCH);
if (!a) throw new Error("no glab artifact for this architecture");
console.log(a.url);
console.log(a.sha256);
'
case "$(uname -m)" in
  x86_64 | amd64) arch=amd64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) fail "no pinned glab for architecture $(uname -m)" ;;
esac
docker run --rm --network none --user "$uid" --read-only --tmpfs /tmp:rw,mode=1777,size=64m -v "$work/app:/app:ro" \
  -e HOME=/tmp -e SMOKE_ARCH="$arch" -w /app/apps/worker --entrypoint node "$runner" --import tsx --input-type=module \
  -e "$tool_js" > "$work/glab.txt" || fail "could not read the pinned glab from the GitLab plugin"
glab_url="$(sed -n 1p "$work/glab.txt")"
glab_sha="$(sed -n 2p "$work/glab.txt")"
glab_file="$(basename "$glab_url")"
mkdir -p "$state/tools"
chmod 755 "$state/tools"
curl -fsSL --max-time 300 -o "$state/tools/$glab_file" "$glab_url" || fail "the pinned glab download failed"
(cd "$state/tools" && printf '%s  %s\n' "$glab_sha" "$glab_file" | sha256sum -c - > /dev/null 2>&1) ||
  fail "the downloaded glab does not match its pinned sha256; it is not installed"
chmod 644 "$state/tools/$glab_file"

docker network create --internal "$net" > /dev/null
# The holder owns the network namespace every container below shares, because the fake-mode broker listens on loopback
# only. The specs' host names are mapped to loopback here, and an unprivileged user may bind 443 in it.
docker run -d --name "$holder" --network "$net" --network-alias broker --user "$uid" \
  --sysctl net.ipv4.ip_unprivileged_port_start=0 "${add_hosts[@]}" \
  --entrypoint sleep "$worker" 3600 > /dev/null

# 1. The cases, their grants and the fake hosts.
docker run -d --name "$fakehost" --network "container:$holder" --user "$uid" --read-only \
  --tmpfs /tmp:rw,mode=1777,size=256m -v "$state:/state" -v "$work/app:/app:ro" -e HOME=/tmp -e GATE_STATE_DIR=/state \
  -e "GATE_ONLY=${GATE_ONLY:-}" -w /app/apps/worker --entrypoint node "$runner" --import tsx \
  /app/scripts/broker-gate/main.ts serve > /dev/null
wait_file "$state/ready" 90 || fail "the fake hosts did not come up within 90s"

# 2. The broker, after the CA exists: it reads the dev CA at start.
docker run -d --name "$broker" --network "container:$holder" --user "$uid" --read-only --tmpfs /tmp:rw,mode=1777,size=256m \
  -v "$state:/state" -e HOME=/tmp -e NODE_ENV=development -e KUBE_MODE=fake -e RUN_CREDENTIAL_BROKER=on \
  -e FAKE_STATE_DIR=/state -e PROVIDER_PLUGINS=fake-code,fake-board -e RUN_EGRESS_ALLOW_CIDRS=127.0.0.0/8,::1/128 \
  -e PUBLIC_ORIGIN=http://localhost:5173 -e DATABASE_APP_URL=x -e DATABASE_OWNER_URL=x -e DATABASE_ADMIN_URL=x \
  -e TEMPORAL_ADDRESS=x -e TEMPORAL_NAMESPACE=default -e BETTER_AUTH_SECRET=smoke-test-secret-smoke-test-secret \
  -e RUNNER_IMAGE=smoke-runner "$worker" node --import tsx src/broker-main.ts > /dev/null
wait_health 60 || fail "the broker's /healthz did not answer 200 within 60s"

# 3. One pod per case phase: the real entrypoint, with the env, token file and run CA a Job would give it.
while IFS=$'\t' read -r id phase dir <&3; do
  # An agent with no credential has nothing to run: its case was checked when it was built.
  if [ "$phase" = none ]; then continue; fi
  printf '%s' "$id" > "$state/current-case"
  args=()
  while IFS= read -r -d '' arg; do args+=("$arg"); done < "$state/$dir/args"
  # A setup case has a throwaway workspace; an agent's start and resume share a volume, as a run's pods share a claim.
  workspace=(--tmpfs '/workspace:rw,exec,mode=1777,size=1g')
  if [ "$phase" != setup ]; then
    volume="agentdesk-smoke-broker-ws-$suffix-$id"
    if [ "$phase" = start ]; then
      docker volume create "$volume" > /dev/null
      volumes+=("$volume")
    fi
    workspace=(-v "$volume:/workspace")
  fi
  docker run -d --name "$pod" --network "container:$holder" --user 10001:10001 --cap-drop ALL \
    --security-opt no-new-privileges --tmpfs /tmp:rw,exec,mode=1777,size=512m "${workspace[@]}" \
    --tmpfs /run/agentdesk:rw,mode=1777,size=8m -v "$state/$dir/ca.crt:/run/agentdesk/broker-ca.crt:ro" \
    -v "$state/$dir/token:/var/run/agentdesk/workspace-token/token:ro" -v "$state/tools:/tools:ro" \
    -v "$state/dev-hosts/ca.crt:/gate/upstream-ca.crt:ro" -e AGENTDESK_SYSTEM_CA_BUNDLE=/gate/upstream-ca.crt \
    "${args[@]}" "$runner" > /dev/null
  if [ "$phase" = setup ]; then
    wait_setup 660 || fail "$id ($phase): the setup did not end in time, at command: $(docker logs "$pod" 2>&1 | sed -n 's/^setup| gate: start //p' | tail -n 1)"
  else
    wait_turn 180 || echo "smoke(broker): $id ($phase): the agent did not end its turn within 180s" >&2
    docker stop -t 20 "$pod" > /dev/null
  fi
  docker logs "$pod" > "$state/$dir/pod.log" 2>&1
  docker rm -f "$pod" > /dev/null
done 3< "$state/cases.tsv"

# 4. The rules.
docker logs "$broker" > "$state/broker.log" 2>&1
gate_main check || fail "the gate found faults (above)"

passed=1
echo "smoke(broker): ok"
