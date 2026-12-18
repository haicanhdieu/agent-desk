#!/usr/bin/env bash
# Run one install, fix or test command. In a runner pod only one such command runs at a time (it holds the lock in
# lock.sh, which verify.sh also takes); anywhere else the command just runs. Waiting for the lock is not a failure.
#
#   bash pod-lock.sh <command> [args…]      run from the worktree; exits with the command's code. In a pod the command
#                                           also runs under the memory guard (scripts/mem-guard.sh): it waits for free
#                                           memory, and a command that would fill the pod is stopped and tried once
#                                           more with one worker; 75 with a MEMGUARD line = no result (memory), not a
#                                           failure of the command
#   bash pod-lock.sh --hold                 in a pod, keep the lock until --release (the Gate verifier, while its stack
#                                           is up); do not wrap commands while holding it: run each heavy one as
#                                           `bash scripts/mem-guard.sh run auto <command>`. Elsewhere does nothing
#   bash pod-lock.sh --release              free a held lock; leaves a running command's lock alone
#
# Never wrap verify.sh: it takes the lock itself.
set -u
[ $# -gt 0 ] || { echo "usage: pod-lock.sh <command> [args…]" >&2; exit 2; }
. "$(dirname "${BASH_SOURCE[0]}")/lock.sh"

if [ "$1" = --release ]; then
  if [ -f "$_lock_dir/hold" ]; then
    kill "$(cat "$_lock_dir/pid")" 2>/dev/null
    rm -rf "$_lock_dir"
  fi
  exit 0
fi

child=
grouped=no
# Wait for the command to really stop before the EXIT trap frees the lock. A guarded command is a process group: the
# guard in it stops what it started, so wait until the whole group is gone.
stop() {
  if [ -n "$child" ]; then
    if [ "$grouped" = yes ]; then
      kill -TERM -- "-$child" 2>/dev/null || kill "$child" 2>/dev/null
      wait "$child" 2>/dev/null
      while kill -0 -- "-$child" 2>/dev/null; do sleep 0.1; done
    else
      kill "$child" 2>/dev/null
      wait "$child" 2>/dev/null
    fi
  fi
  exit "$1"
}
trap 'lock_release' EXIT
trap 'stop 143' TERM
trap 'stop 130' INT

in_pod=no
if [ -f scripts/detect-env.sh ] && bash scripts/detect-env.sh 2>/dev/null | grep -qx 'mode=runner-pod'; then
  in_pod=yes
  # An agent's shell resets between tool calls, so pnpm (in ~/.local/bin) and the pod's memory caps are missing unless
  # this shell loads them; verify.sh does the same.
  # shellcheck source=/dev/null
  [ ! -f scripts/runner-env.sh ] || . scripts/runner-env.sh
fi

if [ "$1" = --hold ]; then
  [ "$in_pod" = yes ] || exit 0
  lock_acquire
  # A detached keeper stands in as the holder after this script ends. It ends by itself after a few hours, so a hold
  # that is never released (a dead agent) is taken over like any other dead holder.
  nohup sleep "${AGENTDESK_HOLD_SECONDS:-14400}" >/dev/null 2>&1 </dev/null &
  echo $! >"$_lock_dir/pid"
  touch "$_lock_dir/hold"
  _lock_mine=no
  exit 0
fi

[ "$in_pod" = no ] || lock_acquire
# In the background and waited for, so a signal is handled while the command still runs.
if [ "$in_pod" = yes ] && [ -f scripts/mem-guard.sh ]; then
  # The lock makes heavy commands take turns; the guard measures: one command alone can still fill the pod.
  # shellcheck source=/dev/null
  . scripts/mem-guard.sh
  if [ ! -t 0 ]; then
    set -m # its own process group, so stop() reaches the guard and its command (not on a terminal: it could not read)
    grouped=yes
  fi
  mem_guard_retry auto "$@" <&0 &
  child=$!
  set +m
else
  "$@" <&0 &
  child=$!
fi
wait "$child"
