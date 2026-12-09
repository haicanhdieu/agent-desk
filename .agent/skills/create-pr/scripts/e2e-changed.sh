#!/usr/bin/env bash
# Runs only the e2e specs the picker selects for the branch (never the whole suite). Called by `verify.sh --e2e`.
#
#   e2e-changed.sh <worktree> <base> <runner_pod yes|no>
#
# Local specs need the stack. It is started here and stopped again. A stack that is already up may belong to another
# checkout, so it is used only with E2E_STACK_READY=1, and is never stopped.
set -u
wt=${1:?worktree}; base=${2:?base}; runner_pod=${3:-no}
cd "$wt" || exit 2

# The case list is the picker's (branch scope), so the gate and the preflight can never disagree. The picker names cases
# only, one `e2e:<target>|<pkg>|<spec>::<title>` line per case; a case runs with -g, never as a whole spec file.
picked=$(node "$(dirname "${BASH_SOURCE[0]}")/../../dev-build/scripts/select-tests.mjs" . "$base" --format jobs | grep -E '^e2e:.*::' || true)
mock=$(printf '%s\n' "$picked" | grep -E '^e2e:mock\|' || true)
local_cases=$(printf '%s\n' "$picked" | grep -E '^e2e:local\|' || true)
[ -n "$mock$local_cases" ] || { echo "e2e: no changed case"; exit 0; }
rc=0

# run_cases <mock|local> <lines>: one playwright run per case (-g takes a regex, so the exact title is escaped).
run_cases() {
  target=$1
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    spec=${line#*|}; spec=${spec#*|}; title=${spec#*::}; spec=${spec%%::*}
    spec=${spec#apps/web/}
    grep_re=$(printf '%s' "$title" | sed 's/[][\\.*^$+?(){}|\/]/\\&/g')
    E2E_TARGET=$target pnpm --filter @agentdesk/web exec playwright test "$spec" -g "$grep_re" || rc=1
  done < <(printf '%s\n' "$2")
}

if [ -n "$mock" ]; then
  pnpm --filter @agentdesk/web exec vite build --mode mock || rc=1
  run_cases mock "$mock"
fi

[ -n "$local_cases" ] || exit $rc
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
  bash scripts/runner-stack.sh up || { echo "FAIL: the stack did not start"; exit 1; }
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
  exit $rc
fi

run_cases local "$local_cases"
exit $rc
