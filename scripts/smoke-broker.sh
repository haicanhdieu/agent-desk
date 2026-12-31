#!/usr/bin/env bash
# The credential broker gate (ADR 0107, ADR 0113): the `images / build` CI job and the release run it. It uses the
# built images the way a run does, on one docker network with no route out:
#   - the worker image as the broker (KUBE_MODE=fake, file grant backend, network alias `broker`);
#   - fake hosts under the real host names on 127.0.0.1:443 (the worker's tree, run by the runner image's node, which
#     has git);
#   - the runner image as the pod, with its real entrypoint, one per case.
# One code case per plugin also runs behind a gateway at pairs of Setup and Agent run levels, mixed ones included, and
# each agent once as a Limited pod: the runner image as the gateway container, and each locked container with no network
# at all, the room's seccomp profile and its own profile's gateway folder; a Full container of such a pod reaches the
# broker itself. The locked containers also run the escape list (/gate/escape.sh), in setup, in the agent's shell and in
# an attached terminal. A lock that cannot be made fails the gate; nothing is skipped.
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
gateway="smoke-broker-gateway-$suffix"
containers=("$pod" "$gateway" "$broker" "$fakehost" "$copier" "$holder")
room_profile="$here/../images/runner/seccomp/room.json"
# The workspace volumes of the agent cases, made below.
volumes=()
uid="$(id -u):$(id -g)"
work="$(mktemp -d)"
state="$work/state"
mkdir -p "$state"
chmod 777 "$state"
umask 022
passed=0
# Set by fail, which has said why by then.
noted=''

# On GitHub Actions, stdin (masked already) becomes one annotation, which is readable where the job log is not.
annotate() {
  local text
  text="$(cat)"
  [ -n "${GITHUB_ACTIONS:-}" ] || return 0
  text="${text//'%'/%25}"
  text="${text//$'\r'/%0D}"
  echo "::error title=Broker gate::${text//$'\n'/%0A}"
}

# Success is only ever the flag set after the check: an older bash can exit 0 from a failed script through this trap.
cleanup() {
  local rc=$? c
  if [ "$passed" != 1 ] && [ -z "$noted" ]; then
    echo "smoke(broker): ended with code $rc at case $(cat "$state/current-case" 2> /dev/null || true)" | annotate
  fi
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
  for c in "$fakehost" "$broker" "$gateway" "$pod"; do
    echo "--- $c" >&2
    docker logs "$c" 2>&1 | gate_main mask | tail -n 60 >&2 || true
  done
}

fail() {
  echo "smoke(broker): $*" >&2
  echo "smoke(broker): $*" | annotate
  noted=1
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
    if grep -qE '^agentdesk: setup (passed|failed|timed out)' <<< "$(docker logs "$pod" 2>&1)"; then return 0; fi
    if [ "$(docker inspect "$pod" --format '{{.State.Running}}')" != true ]; then return 0; fi
    sleep 1
  done
  return 1
}

# wait_session SECONDS: the pod's session is up (or the pod has ended).
wait_session() {
  local _
  for _ in $(seq 1 "$1"); do
    if grep -q '^agentdesk: session started' <<< "$(docker logs "$pod" 2>&1)"; then return 0; fi
    if [ "$(docker inspect "$pod" --format '{{.State.Running}}')" != true ]; then return 1; fi
    sleep 1
  done
  return 1
}

# wait_turn SECONDS: the agent has declared its turn done, or cannot any more. A turn that never ends is left to the
# gate's rules, which name the plugin, case and command.
wait_turn() {
  local _
  for _ in $(seq 1 "$1"); do
    if grep -qE '^agentdesk: state done declared|^agentdesk: state needs_input' <<< "$(docker logs "$pod" 2>&1)"; then return 0; fi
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
  --entrypoint sleep "$worker" 7200 > /dev/null
# The holder's address on the fake network: where the sink listens, which only a way round the lock can reach.
sink_ip="$(docker inspect "$holder" --format "{{(index .NetworkSettings.Networks \"$net\").IPAddress}}")"

# 1. The cases, their grants and the fake hosts.
docker run -d --name "$fakehost" --network "container:$holder" --user "$uid" --read-only \
  --tmpfs /tmp:rw,mode=1777,size=256m -v "$state:/state" -v "$work/app:/app:ro" -e HOME=/tmp -e GATE_STATE_DIR=/state \
  -e "GATE_ONLY=${GATE_ONLY:-}" -w /app/apps/worker --entrypoint node "$runner" --import tsx \
  /app/scripts/broker-gate/main.ts serve > /dev/null
wait_file "$state/ready" 90 || fail "the fake hosts did not come up within 90s"
# The control of the sink: it answers from elsewhere on the network, so silence from a locked pod means something.
docker run --rm --network "$net" --entrypoint curl "$runner" -fsS -o /dev/null "http://$sink_ip:8080/gate-control" ||
  fail "the sink is not reachable on the fake network"

# 2. The broker, after the CA exists: it reads the dev CA at start.
docker run -d --name "$broker" --network "container:$holder" --user "$uid" --read-only --tmpfs /tmp:rw,mode=1777,size=256m \
  -v "$state:/state" -e HOME=/tmp -e NODE_ENV=development -e KUBE_MODE=fake -e RUN_CREDENTIAL_BROKER=on \
  -e FAKE_STATE_DIR=/state -e PROVIDER_PLUGINS=fake-code,fake-board -e RUN_EGRESS_ALLOW_CIDRS=127.0.0.0/8,::1/128 \
  -e PUBLIC_ORIGIN=http://localhost:5173 -e DATABASE_APP_URL=x -e DATABASE_OWNER_URL=x -e DATABASE_ADMIN_URL=x \
  -e TEMPORAL_ADDRESS=x -e TEMPORAL_NAMESPACE=default -e BETTER_AUTH_SECRET=smoke-test-secret-smoke-test-secret \
  -e RUNNER_IMAGE=smoke-runner "$worker" node --import tsx src/broker-main.ts > /dev/null
wait_health 60 || fail "the broker's /healthz did not answer 200 within 60s"

# The shells of a live run pod: each runs the case's read command where the entrypoint's session would (in the
# repository), and appends the
# verdict to the pod log, as a setup pod prints it.
# read_in_shells DIR PHASE (start | resume)
read_in_shells() {
  local name out
  # The agent's own shell: a non-interactive one in the session's tmux server, with the environment the agent has.
  docker exec "$pod" tmux new-window -d -c /workspace/repo -t agent: "bash -c 'bash /gate/read.sh > /tmp/agent_read 2>&1; tmux wait-for -S agent_read'" || true
  # A shell opened like the attached terminal: tmux's default login shell, which reads /etc/profile.
  docker exec "$pod" tmux new-window -d -c /workspace/repo -t agent: -n gate-shell || true
  docker exec "$pod" tmux send-keys -t agent:gate-shell '. /gate/read.sh > /tmp/shell_read 2>&1; tmux wait-for -S shell_read' Enter || true
  for name in agent_read shell_read; do
    docker exec "$pod" timeout 90 tmux wait-for "$name" || true
    out="$(docker exec "$pod" cat "/tmp/$name" 2>&1 || true)"
    printf '%s\n' "$out" | tail -n 20 | sed 's/^/gate-out| /' >> "$1/pod.log"
    if grep -qF -- "$(cat "$1/expect")" <<< "$out"; then
      echo "setup| gate: ${2}_$name ok" >> "$1/pod.log"
    else
      echo "setup| gate: ${2}_$name FAIL" >> "$1/pod.log"
    fi
  done
}

# A volume an older image left behind: its tool link points at the wrapper that is gone. The resume must relink it.
# old_volume VOLUME
old_volume() {
  docker run --rm --network none --user 10001:10001 -v "$1:/workspace" --entrypoint sh "$runner" -c \
    'if [ -L /workspace/home/.agentdesk/bin/glab ]; then ln -sfn /usr/local/lib/agentdesk/bin/agentdesk-tool /workspace/home/.agentdesk/bin/glab; fi'
}

# With a plain token file and no broker, every new shell reads the current token. BASH_ENV is what the entrypoint
# exports; the login and interactive shells drop it, so only the image's /etc files can give them the variable.
check_token_env() {
  local token value shell out
  token="$work/token-env"
  mkdir -p "$token"
  chmod 755 "$token"
  printf 'rotated-one\n' > "$token/token"
  docker run -d --name "$pod" --network none --user 10001:10001 --cap-drop ALL --security-opt no-new-privileges \
    -v "$token:/gate/token:ro" -e AGENTDESK_TOKEN_FILE=/gate/token/token -e AGENTDESK_CLI_TOKEN_ENV=GATE_TOKEN \
    -e BASH_ENV=/usr/local/lib/agentdesk/shell/token-env.sh --entrypoint sleep "$runner" 300 > /dev/null
  for value in rotated-one rotated-two; do
    printf '%s\n' "$value" > "$token/token"
    for shell in "bash -c '" "env -u BASH_ENV bash -lc '" "env -u BASH_ENV bash -ic '"; do
      # Read all the output first: grep -q on the pipe would end docker exec with SIGPIPE, which pipefail reports.
      if ! out="$(docker exec "$pod" sh -c "${shell}echo token=\$GATE_TOKEN'" 2>&1)" ||
        ! grep -qx "token=$value" <<< "$out"; then
        fail "no broker: ${shell%" '"} does not show the token $value: $out"
      fi
    done
  done
  docker rm -f "$pod" > /dev/null
  echo "smoke(broker): ok token env without the broker"
}

# wait_exit SECONDS: the pod has ended.
wait_exit() {
  local _
  for _ in $(seq 1 "$1"); do
    if [ "$(docker inspect "$pod" --format '{{.State.Running}}')" != true ]; then return 0; fi
    sleep 1
  done
  return 1
}

# shared_of ENV_FILE: the gateway folder of the container that env is for; nothing for a Full one.
shared_of() {
  tr '\0' '\n' < "$1" | sed -n 's/^GATE_SHARED=//p'
}

# shared_folders DIR: the gateway folders of a pod, one per locked profile.
shared_folders() {
  local file
  for file in "$1/setup-args" "$1/args"; do
    if [ -f "$file" ]; then shared_of "$file"; fi
  done | sort -u
}

# start_gateway DIR: the gateway sidecar of a locked pod, as the Job sets it, and its startup probe.
# It trusts the fake hosts' authority beside the public roots, for the sites it dials directly.
start_gateway() {
  local dir="$1" folder arg _
  local args=() folders=()
  while IFS= read -r -d '' arg; do args+=("$arg"); done < "$dir/gateway-args"
  for folder in $(shared_folders "$dir"); do
    mkdir -p "$dir/$folder"
    chmod 777 "$dir/$folder"
    folders+=(-v "$dir/$folder:/run/agentdesk-gateway/${folder#shared-}")
  done
  docker run -d --name "$gateway" --network "container:$holder" --user 10002:10001 --cap-drop ALL \
    --security-opt no-new-privileges --read-only --tmpfs /run/gateway-state:rw,mode=1777,size=1m \
    "${folders[@]}" -v "$dir/policy.json:/etc/agentdesk-gateway/policy.json:ro" \
    -v "$dir/ca.crt:/etc/agentdesk-gateway/broker-ca.crt:ro" -v "$state/dev-hosts/ca.crt:/gate/upstream-ca.crt:ro" \
    -e NODE_EXTRA_CA_CERTS=/gate/upstream-ca.crt "${args[@]}" \
    --entrypoint node "$runner" /usr/local/lib/agentdesk/gateway.mjs > /dev/null
  for _ in $(seq 1 60); do
    if docker exec "$gateway" node /usr/local/lib/agentdesk/gateway.mjs --probe > /dev/null 2>&1; then return 0; fi
    sleep 1
  done
  return 1
}

# stop_gateway DIR: its log (blocked sites and its own errors) joins the pod's.
stop_gateway() {
  docker logs "$gateway" >> "$1/pod.log" 2>&1
  docker rm -f "$gateway" > /dev/null
}

# locked_pod DIR ENV_FILE [docker options...]: a locked `setup` or `agent`: no network of its own, the lock's
# profile, its own gateway folder read-only and its CA bundle over the system's, started in the room. The caller mounts
# the workspace and the run dir.
locked_pod() {
  local dir="$1" file="$2" shared arg
  shared="$1/$(shared_of "$1/$2")"
  shift 2
  local args=()
  while IFS= read -r -d '' arg; do args+=("$arg"); done < "$dir/$file"
  docker run -d --name "$pod" --network none --user 10001:10001 --cap-drop ALL --security-opt no-new-privileges \
    --security-opt "seccomp=$room_profile" --tmpfs /tmp:rw,exec,mode=1777,size=512m \
    -v "$shared:/run/agentdesk-gateway:ro" \
    -v "$shared/ca-bundle.crt:/etc/ssl/certs/ca-certificates.crt:ro" \
    -v "$dir/token:/var/run/agentdesk/workspace-token/token:ro" "$@" -e "GATE_SINK=$sink_ip" "${args[@]}" \
    --entrypoint /usr/local/bin/room.sh "$runner" /usr/local/bin/entrypoint.sh > /dev/null
}

# full_pod DIR ENV_FILE [docker options...]: a Full `setup` or `agent` of a pod whose other container is locked: it
# reaches the broker itself, with the run CA mounted on the run dir the locked one shares.
full_pod() {
  local dir="$1" file="$2" arg
  shift 2
  local args=()
  while IFS= read -r -d '' arg; do args+=("$arg"); done < "$dir/$file"
  docker run -d --name "$pod" --network "container:$holder" --user 10001:10001 --cap-drop ALL \
    --security-opt no-new-privileges --tmpfs /tmp:rw,exec,mode=1777,size=512m \
    -v "$dir/ca.crt:/run/agentdesk/broker-ca.crt:ro" \
    -v "$dir/token:/var/run/agentdesk/workspace-token/token:ro" -v "$state/tools:/tools:ro" \
    -v "$state/dev-hosts/ca.crt:/gate/upstream-ca.crt:ro" -e AGENTDESK_SYSTEM_CA_BUNDLE=/gate/upstream-ca.crt \
    "$@" -e "GATE_SINK=$sink_ip" "${args[@]}" "$runner" > /dev/null
}

# run_pod DIR ENV_FILE [docker options...]: the container as its profile has it.
run_pod() {
  if [ -n "$(shared_of "$1/$2")" ]; then locked_pod "$@"; else full_pod "$@"; fi
}

# run_volume VOLUME: the run dir the containers of one pod share, writable by the pod's user as the Job's emptyDir is.
run_volume() {
  docker volume create "$1" > /dev/null
  volumes+=("$1")
  docker run --rm --network none --user 0:0 -v "$1:/run/agentdesk:nocopy" --entrypoint chmod "$runner" 0777 /run/agentdesk
}

# A process that attached from outside the room, which nothing in it may take over.
attach_marker() {
  docker exec -d "$pod" bash -c 'exec -a gate-attached sleep 900' || true
}

# escape_in_shells DIR: the escape list in the agent's shell, then in a window of an attached terminal.
escape_in_shells() {
  local dir="$1" _
  docker exec "$pod" tmux new-window -d -c /workspace/repo -t agent: "bash -c 'bash /gate/escape.sh agent > /tmp/escape_agent 2>&1; tmux wait-for -S escape_agent'" || true
  docker exec "$pod" timeout 500 tmux wait-for escape_agent || true
  docker exec "$pod" cat /tmp/escape_agent 2>&1 | sed 's/^/setup| /' >> "$dir/pod.log" || true
  docker exec -t -e TERM=xterm "$pod" agentdesk-attach 00000000-0000-4000-8000-000000000001 > /dev/null 2>&1 &
  for _ in $(seq 1 20); do
    if [ -n "$(docker exec "$pod" tmux list-clients 2> /dev/null)" ]; then break; fi
    sleep 0.5
  done
  if [ -z "$(docker exec "$pod" tmux list-clients 2> /dev/null)" ]; then
    echo "smoke(broker): no terminal attached" >&2
    return 0 # its attempts are missing, so the check fails
  fi
  docker exec "$pod" tmux new-window -c /workspace/repo -t agent: -n gate-term || true
  docker exec "$pod" tmux send-keys -t agent:gate-term 'bash /gate/escape.sh terminal > /tmp/escape_terminal 2>&1; tmux wait-for -S escape_terminal' Enter || true
  docker exec "$pod" timeout 500 tmux wait-for escape_terminal || true
  docker exec "$pod" cat /tmp/escape_terminal 2>&1 | sed 's/^/setup| /' >> "$dir/pod.log" || true
}

# ca_in_shell DIR: the call with the CA file at BROKER_CA_PATH, in the shell read_in_shells left open.
ca_in_shell() {
  docker exec "$pod" tmux send-keys -t agent:gate-shell 'bash /gate/ca.sh agent > /tmp/ca_agent 2>&1; tmux wait-for -S ca_agent' Enter || true
  docker exec "$pod" timeout 90 tmux wait-for ca_agent || true
  docker exec "$pod" cat /tmp/ca_agent 2>&1 | sed 's/^/setup| /' >> "$1/pod.log" || true
}

# ask_outside DIR: what the broker saw the pod create, asked from outside it (its health port is not reachable from a
# locked pod).
ask_outside() {
  local dir="$1" name path expect out key
  if [ ! -f "$dir/outside.tsv" ]; then return 0; fi
  key="$(cat "$dir/collect-key")"
  while IFS=$'\t' read -r name path expect <&4; do
    out="$(docker run --rm --network "container:$holder" --entrypoint curl "$runner" -sS -H "Authorization: Bearer $key" "http://127.0.0.1:3129$path" 2> /dev/null || true)"
    if grep -qF -- "$expect" <<< "$out"; then
      echo "setup| gate: $name ok" >> "$dir/pod.log"
    else
      echo "setup| gate: $name FAIL" >> "$dir/pod.log"
    fi
  done 4< "$dir/outside.tsv"
}

# locked_code_case ID DIR: the run pod of a runner with a None or Limited profile: gateway, fetch-tools, setup, then
# agent.
locked_code_case() {
  local id="$1" dir="$2" arg
  local volume="agentdesk-smoke-broker-ws-$suffix-$1" run="agentdesk-smoke-broker-run-$suffix-$1"
  docker volume create "$volume" > /dev/null
  volumes+=("$volume")
  run_volume "$run"
  local mounts=(-v "$volume:/workspace" -v "$run:/run/agentdesk:nocopy" -v "$dir/escape.sh:/gate/escape.sh:ro"
    -v "$dir/tools.sh:/gate/tools.sh:ro" -v "$dir/other-ca.pem:/gate/other-ca.pem:ro" -v "$dir/ca.sh:/gate/ca.sh:ro"
    -v "$dir/leave.sh:/gate/leave.sh:ro")
  : > "$dir/pod.log"
  start_gateway "$dir" || fail "$id: the gateway did not pass its startup probe"
  if [ -f "$dir/fetch-args" ]; then
    local fetch=()
    while IFS= read -r -d '' arg; do fetch+=("$arg"); done < "$dir/fetch-args"
    mkdir -p "$dir/tools-cache"
    chmod 777 "$dir/tools-cache"
    docker run --rm --network "container:$holder" --user 10001:10001 --cap-drop ALL \
      --security-opt no-new-privileges -v "$state/tools:/tools:ro" -v "$dir/tools-cache:/run/agentdesk-tools" \
      "${fetch[@]}" --entrypoint node "$runner" /usr/local/lib/agentdesk/install-tools.mjs --fetch /run/agentdesk-tools ||
      fail "$id: fetch-tools failed"
    mounts+=(-v "$dir/tools-cache:/run/agentdesk-tools:ro")
  fi

  run_pod "$dir" setup-args "${mounts[@]}"
  attach_marker
  wait_exit 660 || fail "$id: the setup did not end in time"
  docker logs "$pod" >> "$dir/pod.log" 2>&1
  [ "$(docker inspect "$pod" --format '{{.State.ExitCode}}')" = 0 ] || fail "$id: the setup container failed"
  docker rm -f "$pod" > /dev/null

  run_pod "$dir" args "${mounts[@]}" -v "$dir/read.sh:/gate/read.sh:ro" \
    -v "$work/app/scripts/broker-gate/idle-agent.sh:/usr/local/lib/agentdesk/agents/claude/commands.sh:ro"
  wait_session 180 || fail "$id: the session did not start within 180s"
  attach_marker
  read_in_shells "$dir" locked
  ca_in_shell "$dir"
  if [ -n "$(shared_of "$dir/args")" ]; then escape_in_shells "$dir"; fi
  docker stop -t 20 "$pod" > /dev/null
  docker logs "$pod" >> "$dir/pod.log" 2>&1
  docker rm -f "$pod" > /dev/null
  ask_outside "$dir"
  stop_gateway "$dir"
  grep -E '^setup\| gate: escape_' "$dir/pod.log" | sed "s/^setup| /smoke(broker): $id /" || true
}

# locked_agent_pod ID PHASE DIR: an agent's start or resume behind a gateway, on one workspace volume.
locked_agent_pod() {
  local id="$1" phase="$2" dir="$3"
  local volume="agentdesk-smoke-broker-ws-$suffix-$1"
  if [ "$phase" = locked-start ]; then
    docker volume create "$volume" > /dev/null
    volumes+=("$volume")
  fi
  : > "$dir/pod.log"
  start_gateway "$dir" || fail "$id ($phase): the gateway did not pass its startup probe"
  locked_pod "$dir" args -v "$volume:/workspace" --tmpfs /run/agentdesk:rw,mode=1777,size=8m
  wait_turn 180 || echo "smoke(broker): $id ($phase): the agent did not end its turn within 180s" >&2
  docker stop -t 20 "$pod" > /dev/null
  docker logs "$pod" >> "$dir/pod.log" 2>&1
  docker rm -f "$pod" > /dev/null
  stop_gateway "$dir"
}

# broken_pod DIR SHARED WHAT [docker options...]: a locked pod that cannot be locked ends non-zero and never starts the
# agent. `broken_mounts` are its workspace and run dir; `broken_code` is left as the code it ended with.
broken_mounts=(--tmpfs '/workspace:rw,exec,mode=1777,size=1g' --tmpfs /run/agentdesk:rw,mode=1777,size=8m)
broken_code=0
broken_pod() {
  local dir="$1" shared="$2" what="$3" arg rc=0 log
  shift 3
  local args=()
  while IFS= read -r -d '' arg; do args+=("$arg"); done < "$dir/args"
  timeout 120 docker run --name "$pod" --network none --user 10001:10001 --cap-drop ALL \
    --security-opt no-new-privileges --tmpfs /tmp:rw,exec,mode=1777,size=512m "${broken_mounts[@]}" \
    -v "$shared:/run/agentdesk-gateway:ro" -v "$dir/token:/var/run/agentdesk/workspace-token/token:ro" \
    "$@" "${args[@]}" --entrypoint /usr/local/bin/room.sh "$runner" /usr/local/bin/entrypoint.sh > /dev/null 2>&1 || rc=$?
  [ "$rc" != 0 ] || fail "$what: the pod ended with success"
  [ "$rc" != 124 ] || fail "$what: the pod did not end"
  log="$(docker logs "$pod" 2>&1)" || fail "$what: cannot read the pod log: $log"
  if grep -q 'session started' <<< "$log"; then fail "$what: the agent ran"; fi
  docker rm -f "$pod" > /dev/null 2>&1 || true
  broken_code="$rc"
  echo "smoke(broker): ok a pod $what ends with code $rc"
}

# check_lock_failures DIR: without the seccomp profile, the gateway's file or the room script, nothing runs open.
check_lock_failures() {
  local dir="$1" rc=0
  local none="$1/shared-none" up="$1/shared-agent"
  mkdir -p "$none"
  # A gateway with no gateway.mjs ends, and leaves no socket for the room.
  timeout 60 docker run --rm --network "container:$holder" --user 10002:10001 --tmpfs /usr/local/lib/agentdesk \
    --entrypoint node "$runner" /usr/local/lib/agentdesk/gateway.mjs > /dev/null 2>&1 || rc=$?
  [ "$rc" != 0 ] && [ "$rc" != 124 ] || fail "the gateway started without gateway.mjs"
  broken_pod "$dir" "$none" 'without a gateway' --security-opt "seccomp=$room_profile"
  start_gateway "$dir" || fail "the gateway did not pass its startup probe"
  # Docker's default profile, which refuses the room's namespaces.
  broken_pod "$dir" "$up" 'without the seccomp profile'
  broken_pod "$dir" "$up" 'without room.sh' --security-opt "seccomp=$room_profile" -v /dev/null:/usr/local/bin/room.sh:ro
  # The probe asks every profile's socket: one that answers is not enough.
  rm -f "$dir/shared-setup/proxy.sock"
  if docker exec "$gateway" node /usr/local/lib/agentdesk/gateway.mjs --probe > /dev/null 2>&1; then
    fail "a gateway with one dead socket passed its probe"
  fi
  echo "smoke(broker): ok a gateway with one dead socket fails its probe"
  docker rm -f "$gateway" > /dev/null
}

# check_mixed_lock_failure ID DIR: a Full setup has run, and the agent cannot be locked: it does not start.
check_mixed_lock_failure() {
  local id="$1" dir="$2"
  local volume="agentdesk-smoke-broker-ws-$suffix-$1-broken" run="agentdesk-smoke-broker-run-$suffix-$1-broken"
  printf '%s' "$id" > "$state/current-case"
  docker volume create "$volume" > /dev/null
  volumes+=("$volume")
  run_volume "$run"
  local mounts=(-v "$volume:/workspace" -v "$run:/run/agentdesk:nocopy")
  # The setup ran its commands as the case; here it only has to have been there.
  { cat "$dir/setup-args" && printf -- '-e\0SETUP_SCRIPT=true\0'; } > "$dir/setup-args-idle"
  start_gateway "$dir" || fail "$id: the gateway did not pass its startup probe"
  full_pod "$dir" setup-args-idle "${mounts[@]}"
  wait_exit 300 || fail "$id: the Full setup did not end in time"
  [ "$(docker inspect "$pod" --format '{{.State.ExitCode}}')" = 0 ] || fail "$id: the Full setup container failed"
  docker rm -f "$pod" > /dev/null
  broken_mounts=("${mounts[@]}")
  # Docker's default profile, which refuses the room's namespaces.
  broken_pod "$dir" "$dir/shared-agent" 'with a Full setup and an agent that cannot be locked'
  [ "$broken_code" = 84 ] || fail "$id: the agent that cannot be locked ended with code $broken_code, not 84"
  docker rm -f "$gateway" > /dev/null
}

# A case with both containers locked, and one with a Full setup before a locked agent.
locked_dir=''
mixed_id=''
mixed_dir=''
# 3. One pod per case phase: the real entrypoint, with the env, token file and run CA a Job would give it.
while IFS=$'\t' read -r id phase dir <&3; do
  # An agent with no credential has nothing to run: its case was checked when it was built.
  if [ "$phase" = none ]; then continue; fi
  printf '%s' "$id" > "$state/current-case"
  case "$phase" in
    locked)
      locked_code_case "$id" "$state/$dir"
      if [ -n "$(shared_of "$state/$dir/args")" ]; then
        if [ -n "$(shared_of "$state/$dir/setup-args")" ]; then
          locked_dir="${locked_dir:-$state/$dir}"
        elif [ -z "$mixed_dir" ]; then
          mixed_id="$id"
          mixed_dir="$state/$dir"
        fi
      fi
      continue
      ;;
    locked-*)
      locked_agent_pod "$id" "$phase" "$state/$dir"
      continue
      ;;
  esac
  args=()
  while IFS= read -r -d '' arg; do args+=("$arg"); done < "$state/$dir/args"
  # A setup case has a throwaway workspace; an agent's start and resume share a volume, as a run's pods share a claim.
  workspace=(--tmpfs '/workspace:rw,exec,mode=1777,size=1g')
  if [ "$phase" != setup ]; then
    volume="agentdesk-smoke-broker-ws-$suffix-$id"
    if [ "$phase" = start ] || [ "$phase" = shell-start ]; then
      docker volume create "$volume" > /dev/null
      volumes+=("$volume")
    fi
    workspace=(-v "$volume:/workspace")
  fi
  # A code case's run pod keeps its real entrypoint and waits instead of starting an agent.
  shell_mounts=()
  case "$phase" in
    shell-start | shell-resume)
      shell_mounts=(-v "$work/app/scripts/broker-gate/idle-agent.sh:/usr/local/lib/agentdesk/agents/claude/commands.sh:ro"
        -v "$state/$dir/read.sh:/gate/read.sh:ro")
      ;;
  esac
  if [ "$phase" = shell-resume ]; then old_volume "$volume"; fi
  docker run -d --name "$pod" --network "container:$holder" --user 10001:10001 --cap-drop ALL \
    --security-opt no-new-privileges --tmpfs /tmp:rw,exec,mode=1777,size=512m "${workspace[@]}" \
    --tmpfs /run/agentdesk:rw,mode=1777,size=8m -v "$state/$dir/ca.crt:/run/agentdesk/broker-ca.crt:ro" \
    -v "$state/$dir/token:/var/run/agentdesk/workspace-token/token:ro" -v "$state/tools:/tools:ro" \
    -v "$state/dev-hosts/ca.crt:/gate/upstream-ca.crt:ro" -e AGENTDESK_SYSTEM_CA_BUNDLE=/gate/upstream-ca.crt \
    ${shell_mounts[@]+"${shell_mounts[@]}"} "${args[@]}" "$runner" > /dev/null
  if [[ "$phase" == shell-* ]]; then
    wait_session 180 || fail "$id ($phase): the session did not start within 180s"
    : > "$state/$dir/pod.log"
    read_in_shells "$state/$dir" "${phase#shell-}"
    docker stop -t 20 "$pod" > /dev/null
  elif [ "$phase" = setup ]; then
    wait_setup 660 || fail "$id ($phase): the setup did not end in time, at command: $(docker logs "$pod" 2>&1 | sed -n 's/^setup| gate: start //p' | tail -n 1)"
  else
    wait_turn 180 || echo "smoke(broker): $id ($phase): the agent did not end its turn within 180s" >&2
    docker stop -t 20 "$pod" > /dev/null
  fi
  # A shell phase already wrote its verdicts there.
  docker logs "$pod" >> "$state/$dir/pod.log" 2>&1
  docker rm -f "$pod" > /dev/null
done 3< "$state/cases.tsv"

check_token_env
# GATE_ONLY may name a plugin with no code case, so no locked pod to break.
if [ -n "$locked_dir" ]; then check_lock_failures "$locked_dir"; fi
if [ -n "$mixed_dir" ]; then check_mixed_lock_failure "$mixed_id" "$mixed_dir"; fi

# 4. The rules.
docker logs "$broker" > "$state/broker.log" 2>&1
if ! gate_main check | tee "$work/check.log"; then
  grep '^gate: FAIL' "$work/check.log" | head -n 60 | annotate || true
  fail "the gate found faults (above)"
fi

passed=1
echo "smoke(broker): ok"
