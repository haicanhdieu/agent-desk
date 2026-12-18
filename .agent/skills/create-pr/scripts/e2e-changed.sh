#!/usr/bin/env bash
# Runs only the e2e cases the picker selects for the branch (never a whole spec file). Called by `pr-gates.sh --e2e`.
#
#   e2e-changed.sh <worktree> <base> <runner_pod yes|no>
#
# Local specs need the stack. It is started here and stopped again. A stack that is already up may belong to another
# checkout, so it is used only with E2E_STACK_READY=1, and is never stopped.
#
# Every heavy step (the stack start, the mock build, each playwright run) goes through the memory guard
# (scripts/mem-guard.sh), and in a runner pod Playwright gets --workers=1. Exit 75 = a step was stopped for memory twice
# and nothing else failed: no result, not a test failure.
set -u
wt=${1:?worktree}; base=${2:?base}; runner_pod=${3:-no}
lib=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd) # before cd
cd "$wt" || exit 2
if [ -f "$lib/../../../../scripts/mem-guard.sh" ]; then
  # shellcheck source=/dev/null
  . "$lib/../../../../scripts/mem-guard.sh"
else
  mem_guard_retry() { shift; "$@"; }
fi
memguard=0
guarded() { # guarded <command…>: 0 passed; a failure sets rc, a memory stop sets memguard
  local r
  mem_guard_retry auto "$@"; r=$?
  if [ "$r" -eq 75 ]; then memguard=1; elif [ "$r" -ne 0 ]; then rc=1; fi
  return "$r"
}
finish() { # finish: the script's exit code
  if [ "$rc" -eq 0 ] && [ "$memguard" -eq 1 ]; then echo "MEMGUARD: an e2e step was stopped for memory twice: no result (memory), not a test failure"; exit 75; fi
  exit "$rc"
}

# The case list is the picker's (branch scope), so the gate and the preflight can never disagree: one
# `e2e:<target>|<pkg>|<spec>::<pattern>` line per spec, run as one command with -g.
picked=$(node "$lib/../../dev-build/scripts/select-tests.mjs" . "$base" --format jobs | grep -E '^e2e:.*::' || true)
mock=$(printf '%s\n' "$picked" | grep -E '^e2e:mock\|' || true)
local_cases=$(printf '%s\n' "$picked" | grep -E '^e2e:local\|' || true)
[ -n "$mock$local_cases" ] || { echo "e2e: no changed case"; exit 0; }
rc=0

# run_cases <mock|local> <lines>: one playwright run per spec, so the cases of a serial group keep their order.
one_worker=()
[ "$runner_pod" != yes ] || one_worker=(--workers=1) # one Chromium at a time in a pod
run_cases() {
  target=$1
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    spec=${line#*|}; spec=${spec#*|}; pattern=${spec#*::}; spec=${spec%%::*}
    E2E_TARGET=$target guarded pnpm --filter @agentdesk/web exec playwright test "${spec#apps/web/}" -g "$pattern" ${one_worker[@]+"${one_worker[@]}"}
  done < <(printf '%s\n' "$2")
}

if [ -n "$mock" ]; then
  guarded pnpm --filter @agentdesk/web exec vite build --mode mock
  run_cases mock "$mock"
fi

[ -n "$local_cases" ] || finish
stack_up() { curl -fsS -o /dev/null http://localhost:3000/healthz 2>/dev/null && curl -fsS -o /dev/null http://localhost:5173 2>/dev/null; }
started=''
stop_stack() {
  case "$started" in
    devbox) devbox run stop ;;
    pod) bash scripts/runner-stack.sh down ;;
  esac
}
trap stop_stack EXIT

if curl -fsS -o /dev/null http://localhost:3000/healthz 2>/dev/null; then
  if [ "${E2E_STACK_READY:-}" != 1 ]; then
    echo "FAIL: a stack is already running and may belong to another checkout. Stop it, or set E2E_STACK_READY=1 if it runs this worktree."
    exit 1
  fi
elif [ "$runner_pod" = yes ]; then
  started=pod
  guarded bash scripts/runner-stack.sh up || { echo "FAIL: the stack did not start"; finish; }
elif docker ps >/dev/null 2>&1; then
  started=devbox
  devbox run dev-bg || { echo "FAIL: the stack did not start"; exit 1; }
  deadline=$(($(date +%s) + ${VERIFY_STACK_TIMEOUT:-600}))
  until stack_up; do
    [ "$(date +%s)" -lt "$deadline" ] || { echo "FAIL: the stack was not ready in time"; exit 1; }
    sleep 5
  done
else
  # AGENTS.md "E2E for every implementation": the one case where a spec may stay unrun. The PR must list it.
  echo "E2E NOT RUN (no container engine), list in the PR as written, not run: $local_cases"
  finish
fi

run_cases local "$local_cases"
finish
