#!/usr/bin/env bash
# Run one install, fix or test command. In a runner pod only one such command runs at a time (it holds the lock in
# lock.sh, which verify.sh also takes); anywhere else the command just runs. Waiting for the lock is not a failure.
#
#   bash pod-lock.sh <command> [args…]      run from the worktree; exits with the command's code
#
# Never wrap verify.sh: it takes the lock itself.
set -u
[ $# -gt 0 ] || { echo "usage: pod-lock.sh <command> [args…]" >&2; exit 2; }
. "$(dirname "${BASH_SOURCE[0]}")/lock.sh"

child=
trap 'lock_release' EXIT
trap '[ -z "$child" ] || kill "$child" 2>/dev/null; exit 143' TERM
trap '[ -z "$child" ] || kill "$child" 2>/dev/null; exit 130' INT

if [ -f scripts/detect-env.sh ] && bash scripts/detect-env.sh 2>/dev/null | grep -qx 'mode=runner-pod'; then
  lock_acquire
fi
# In the background and waited for, so a signal is handled while the command still runs.
"$@" <&0 &
child=$!
wait "$child"
