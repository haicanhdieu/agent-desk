#!/usr/bin/env bash
# Runs only the e2e specs the branch adds or changes (never the whole suite). Called by `verify.sh --e2e`.
#
#   e2e-changed.sh <worktree> <base> <runner_pod yes|no>
#
# Local specs need the stack. It is started here and stopped again. A stack that is already up may belong to another
# checkout, so it is used only with E2E_STACK_READY=1, and is never stopped.
set -u
wt=${1:?worktree}; base=${2:?base}; runner_pod=${3:-no}
cd "$wt" || exit 2

changed=$(git diff --name-only --diff-filter=d "$base"...HEAD -- apps/web/e2e)
specs=$(printf '%s\n' "$changed" | grep -E '\.spec\.ts$' || true)
# A changed helper reaches every spec that imports it.
for helper in $(printf '%s\n' "$changed" | grep -E '\.ts$' | grep -vE '\.spec\.ts$' || true); do
  name=$(basename "$helper" .ts)
  specs="$specs
$(grep -rlE "from '(\./|\.\./[a-z]+/)$name'" apps/web/e2e --include='*.spec.ts' || true)"
done
specs=$(printf '%s\n' "$specs" | sed '/^$/d' | sort -u)
mock=$(printf '%s\n' "$specs" | sed -n 's#^apps/web/\(e2e/mock/.*\)#\1#p' | tr '\n' ' ')
local_specs=$(printf '%s\n' "$specs" | sed -n 's#^apps/web/\(e2e/local/.*\)#\1#p' | tr '\n' ' ')
[ -n "$mock$local_specs" ] || { echo "e2e: no changed spec"; exit 0; }
rc=0

if [ -n "$mock" ]; then
  # shellcheck disable=SC2086 # spec paths hold no spaces
  { pnpm --filter @agentdesk/web exec vite build --mode mock &&
    E2E_TARGET=mock pnpm --filter @agentdesk/web exec playwright test $mock; } || rc=1
fi

[ -n "$local_specs" ] || exit $rc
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
  echo "E2E NOT RUN (no container engine), list in the PR as written, not run: $local_specs"
  exit $rc
fi

# shellcheck disable=SC2086
E2E_TARGET=local pnpm --filter @agentdesk/web exec playwright test $local_specs || rc=1
exit $rc
