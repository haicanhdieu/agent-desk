# shellcheck shell=bash
# Source me. One machine-wide lock, so that heavy commands (installs, lint, typecheck, tests) take turns: verify.sh
# always takes it, pod-lock.sh only in a runner pod. A mkdir lock works in bash 3 on macOS and in the pod; a holder
# that is gone (killed, crashed) or never wrote its pid is taken over. While it is held, AGENTDESK_LOCK_HELD=1 is
# exported, so a command run under the lock that asks for it again goes ahead instead of waiting for itself.
#
# LOCK_NAME picks a second, independent lock (default verify; Task 5 uses git for commits; only [a-z0-9-]): dir
# ${TMPDIR:-/tmp}/agentdesk-<LOCK_NAME>.lock, held flag AGENTDESK_LOCK_HELD_<NAME in capitals>. The default lock keeps
# its old names (VERIFY_LOCK_DIR, AGENTDESK_LOCK_HELD), so verify.sh and pod-lock.sh need no change.
#
# The lock stays in the temp folder on purpose, unlike the run's other state (ledger, logs, mem.tsv: `<git dir>/dev-build`
# on the pod's volume): a pod that is killed takes its lock with it, so a resumed run never waits for a dead holder.

_lock_name=${LOCK_NAME:-verify}
# The name becomes a path that lock_acquire may rm -rf: only [a-z0-9-] is taken, anything else is the default lock.
# Spelled out, not a-z: a range can take capitals in some locales.
case "$_lock_name" in *[!abcdefghijklmnopqrstuvwxyz0123456789-]*) _lock_name=verify ;; esac
if [ "$_lock_name" = verify ]; then
  _lock_dir=${VERIFY_LOCK_DIR:-${TMPDIR:-/tmp}/agentdesk-verify.lock}
  _lock_held=AGENTDESK_LOCK_HELD
else
  _lock_dir=${TMPDIR:-/tmp}/agentdesk-$_lock_name.lock
  _lock_held=AGENTDESK_LOCK_HELD_$(printf %s "$_lock_name" | tr 'a-z-' 'A-Z_')
fi
_lock_mine=no

lock_acquire() {
  [ -z "${!_lock_held:-}" ] || return 0
  local holder
  until mkdir "$_lock_dir" 2>/dev/null; do
    holder=$(cat "$_lock_dir/pid" 2>/dev/null || true)
    if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then rm -rf "$_lock_dir"; continue; fi
    if [ -z "$holder" ] && [ -n "$(find "$_lock_dir" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then rm -rf "$_lock_dir"; continue; fi
    sleep "${AGENTDESK_LOCK_POLL:-2}" # seconds between tries; tests set it lower
  done
  _lock_mine=yes
  echo $$ >"$_lock_dir/pid"
  export "$_lock_held=1"
}

lock_release() {
  [ "$_lock_mine" = yes ] || return 0
  rm -rf "$_lock_dir"
  _lock_mine=no
  unset "$_lock_held"
}
