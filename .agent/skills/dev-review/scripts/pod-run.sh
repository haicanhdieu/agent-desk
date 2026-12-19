#!/usr/bin/env bash
# One way to fix, install or run a command for a PR checkout, on a runner pod or not.
#
#   bash pod-run.sh <worktree> fix                 auto-fix the changed files (until it prints "fix: clean.")
#   bash pod-run.sh <worktree> install [args…]     pnpm install
#   bash pod-run.sh <worktree> run <command> [args…]
#
# A runner pod has no devbox (docs/runbooks/runner-pod.md): fix is scripts/fix-changed.mjs, and every command goes
# through dev-build's pod-lock.sh, which loads scripts/runner-env.sh (pnpm, memory caps) and runs one heavy command at a
# time. Elsewhere fix and install go through devbox when it is there.
#
# Every command also runs under the repo's memory guard (shared-scripts/mem-guard.sh run --label pod-run-<what> --retry-low),
# inside the lock, so it cannot push the pod past its fixed memory limit; MEM_GUARD overrides the guard's path, and
# without the guard the command runs as before. Exits with the command's code; 76 = the guard stopped it (retryable:
# wait for headroom, run it once more, then report); 2 = bad input.
set -euo pipefail

usage() { sed -n '2,14p' "$0" >&2; exit 2; }
[ $# -ge 2 ] || usage
wt=$1 what=$2
shift 2
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P) # before cd
lock=$here/../../shared-scripts/pod-lock.sh
guard=${MEM_GUARD-$here/../../shared-scripts/mem-guard.sh}
cd "$wt" || exit 2

# Read all of its output: under pipefail an early `grep -q` kills it with SIGPIPE and the pod is not seen.
env_mode=unknown
[ ! -f scripts/detect-env.sh ] || env_mode=$(bash scripts/detect-env.sh 2>/dev/null | sed -n 's/^mode=//p')
devbox=no
if [ "$env_mode" != runner-pod ] && command -v devbox >/dev/null 2>&1; then devbox=yes; fi

case $what in
  fix)
    [ $# -eq 0 ] || usage
    if [ "$devbox" = yes ]; then set -- devbox run fix; else set -- node scripts/fix-changed.mjs; fi
    ;;
  install)
    if [ "$devbox" = yes ]; then set -- devbox run -- pnpm install "$@"; else set -- pnpm install "$@"; fi
    ;;
  run) [ $# -gt 0 ] || usage ;;
  *) usage ;;
esac
if [ -n "$guard" ] && [ -f "$guard" ]; then set -- bash "$guard" run --label "pod-run-$what" --retry-low -- "$@"; fi
exec bash "$lock" "$@"
