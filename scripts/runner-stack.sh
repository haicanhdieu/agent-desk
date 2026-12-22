#!/usr/bin/env bash
# The local e2e stack without devbox or Docker, for the runner pod (docs/runbooks/runner-pod.md). Needs
# `RUNNER_SETUP_PROFILE=test` (or full) from scripts/runner-setup.sh.
#
#   scripts/runner-stack.sh up      Postgres (:54329) + Temporal dev server (:7233) -> migrate -> api (:3000) + worker
#                                   -> credential broker (:3128 proxy, :3129 health), started once the api is ready
#   scripts/runner-stack.sh down    stop everything it started (and KUBE_MODE=fake run "pods")
#   scripts/runner-stack.sh status  one line per service
#
# Then: `pnpm test:e2e:local` (scripts/e2e-local.ts) and `pnpm --filter @agentdesk/web exec playwright test e2e/local`
# (Playwright starts Vite itself). Ports and the Postgres admin login match .env.example; a changed .env must keep them.
# State, logs and PID files live in RUNNER_STACK_DIR (default .agentdesk/runner-stack, git-ignored).
# RUNNER_STACK_APPS=0 starts only Postgres + Temporal (+ migrate).
# The broker needs RUN_CREDENTIAL_BROKER=on in .env (as in .env.example); runs wait for it while it is not healthy.
# `up` starts and waits for it only when the switch is on (environment or .env).
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
# shellcheck source=scripts/runner-env.sh
. scripts/runner-env.sh

dir="${RUNNER_STACK_DIR:-$root/.agentdesk/runner-stack}"
logs="$dir/logs"
pg_port=54329
temporal_port=7233
api_port=3000
broker_health_url="http://127.0.0.1:3129/healthz"
# Dev-only admin login from .env.example (DATABASE_ADMIN_URL); the stack listens on 127.0.0.1 only.
pg_admin_password=postgres
pg_bin="${TEST_PG_BIN_DIR:-}"

# True when RUN_CREDENTIAL_BROKER=on: an exported variable wins over .env, as it does for the apps.
broker_switch_on() {
  local v="${RUN_CREDENTIAL_BROKER-}"
  if [ -z "$v" ] && [ -f .env ]; then
    v="$(sed -n 's/^RUN_CREDENTIAL_BROKER=//p' .env | tail -n 1 | tr -d "\"' \r")"
  fi
  [ "$v" = on ]
}

die() {
  echo "runner-stack: $*" >&2
  exit 1
}

# wait_for <what> <seconds> <command...>: poll until the command succeeds.
wait_for() {
  local what="$1" secs="$2" i
  shift 2
  for ((i = 0; i < secs * 5; i++)); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 0.2
  done
  die "$what not ready after ${secs}s (logs: $logs)"
}

alive() { [ -f "$dir/$1.pid" ] && kill -0 "$(cat "$dir/$1.pid")" 2>/dev/null; }

# start_bg <name> <command...>: own process group (setsid) so `down` stops the whole tree; output to logs/<name>.log.
start_bg() {
  local name="$1"
  shift
  if alive "$name"; then
    echo "$name: already running"
    return
  fi
  setsid "$@" >"$logs/$name.log" 2>&1 </dev/null &
  echo $! >"$dir/$name.pid"
}

stop_bg() {
  local name="$1" pid i
  [ -f "$dir/$name.pid" ] || return 0
  pid="$(cat "$dir/$name.pid")"
  if kill -0 "$pid" 2>/dev/null; then
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
    for ((i = 0; i < 50; i++)); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.2
    done
    kill -KILL -- "-$pid" 2>/dev/null || true
  fi
  rm -f "$dir/$name.pid"
  echo "$name: stopped"
}

# KUBE_MODE=fake runs each run "pod" as a detached node process. There is no procps (pkill) in the runner image, so
# scan /proc for the command line instead.
stop_fake_pods() {
  local f pid
  for f in /proc/[0-9]*/cmdline; do
    pid="${f#/proc/}"
    pid="${pid%/cmdline}"
    if tr '\0' ' ' <"$f" 2>/dev/null | grep -q 'kube/fake-pod\.mjs'; then kill -TERM "$pid" 2>/dev/null || true; fi
  done
}

pg_ctl_cmd() { "$pg_bin/pg_ctl" -D "$dir/pgdata" "$@"; }

temporal_healthy() { temporal operator cluster health --address "127.0.0.1:$temporal_port"; }
api_ready() { curl -fsS "http://127.0.0.1:$api_port/readyz"; }
broker_ready() { curl -fsS "$broker_health_url"; }

up() {
  if [ -z "$pg_bin" ] || [ ! -x "$pg_bin/pg_ctl" ]; then
    die "no Postgres binaries; run RUNNER_SETUP_PROFILE=test bash scripts/runner-setup.sh"
  fi
  command -v temporal >/dev/null || die "no temporal CLI; run RUNNER_SETUP_PROFILE=test bash scripts/runner-setup.sh"
  mkdir -p "$logs"
  [ -f .env ] || cp .env.example .env

  echo "==> postgres on 127.0.0.1:$pg_port"
  if [ ! -f "$dir/pgdata/PG_VERSION" ]; then
    local pwfile="$dir/pwfile"
    (umask 077 && printf '%s\n' "$pg_admin_password" >"$pwfile")
    "$pg_bin/initdb" -D "$dir/pgdata" -U postgres --pwfile="$pwfile" --auth=scram-sha-256 --encoding=UTF8 \
      --no-locale >"$logs/initdb.log" 2>&1 || {
      rm -f "$pwfile"
      die "initdb failed (log: $logs/initdb.log)"
    }
    rm -f "$pwfile"
  fi
  if pg_ctl_cmd status >/dev/null 2>&1; then
    echo "postgres: already running"
  else
    pg_ctl_cmd -l "$logs/postgres.log" -w -t 60 -o "-p $pg_port -k $dir -h 127.0.0.1" start >/dev/null ||
      die "postgres did not start (log: $logs/postgres.log)"
  fi

  echo "==> temporal dev server on 127.0.0.1:$temporal_port (namespace agentdesk)"
  start_bg temporal temporal server start-dev --headless --ip 127.0.0.1 --port "$temporal_port" \
    --namespace agentdesk --db-filename "$dir/temporal.db" --log-level warn
  wait_for temporal 60 temporal_healthy

  echo "==> migrate"
  pnpm --filter @agentdesk/api migrate >"$logs/migrate.log" 2>&1 || die "migrate failed (log: $logs/migrate.log)"

  echo "==> seed dev admin"
  pnpm --filter @agentdesk/api seed:dev-admin >"$logs/seed-dev-admin.log" 2>&1 || die "seed-dev-admin failed (log: $logs/seed-dev-admin.log)"

  if [ "${RUNNER_STACK_APPS:-1}" = 0 ]; then
    echo "==> up (services only). Logs: $logs"
    return
  fi
  echo "==> api (:$api_port) and worker"
  # .env holds a relative FAKE_STATE_DIR; core resolves it against the repo root but the fake plugin reads it raw, so
  # the api (cwd apps/api) would look in the wrong place. An exported variable wins over --env-file-if-exists.
  export FAKE_STATE_DIR="$root/.agentdesk/fake"
  # The pod's own BOT_NAME (its QA identity) must not leak in: the e2e specs expect the default bot login (.env.example).
  HOST=127.0.0.1 start_bg api env -u BOT_NAME pnpm --filter @agentdesk/api exec tsx --env-file-if-exists=../../.env src/main.ts
  start_bg worker env -u BOT_NAME pnpm --filter @agentdesk/worker exec tsx --env-file-if-exists=../../.env src/main.ts
  wait_for api 120 api_ready
  # The broker reads the dev CA that the api writes, so it starts only once the api is ready. With the switch off it
  # would refuse to start (broker-main.ts), so it is not started and not waited for.
  if broker_switch_on; then
    echo "==> credential broker (:3129)"
    start_bg broker env -u BOT_NAME pnpm --filter @agentdesk/worker broker
    wait_for broker "${BROKER_WAIT_SECONDS:-60}" broker_ready
  else
    echo "==> credential broker skipped (RUN_CREDENTIAL_BROKER is not on)"
  fi
  echo "==> up. Logs: $logs. Next: pnpm test:e2e:local"
}

down() {
  stop_bg broker
  stop_bg api
  stop_bg worker
  stop_fake_pods
  stop_bg temporal
  if [ -n "$pg_bin" ] && [ -f "$dir/pgdata/PG_VERSION" ] && pg_ctl_cmd status >/dev/null 2>&1; then
    pg_ctl_cmd -m fast -w stop >/dev/null
    echo "postgres: stopped"
  fi
}

status() {
  local s
  if [ -n "$pg_bin" ] && [ -f "$dir/pgdata/PG_VERSION" ] && pg_ctl_cmd status >/dev/null 2>&1; then s=up; else s=down; fi
  echo "postgres: $s"
  for s in temporal api worker broker; do
    if alive "$s"; then echo "$s: up (pid $(cat "$dir/$s.pid"))"; else echo "$s: down"; fi
  done
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  status) status ;;
  *)
    echo "usage: scripts/runner-stack.sh up|down|status" >&2
    exit 64
    ;;
esac
