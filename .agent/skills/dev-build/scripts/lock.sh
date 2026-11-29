# shellcheck shell=bash
# Source me. One machine-wide lock, so that heavy commands (installs, lint, typecheck, tests) take turns: verify.sh
# always takes it, pod-lock.sh only in a runner pod. A mkdir lock works in bash 3 on macOS and in the pod; a holder
# that is gone (killed, crashed) or never wrote its pid is taken over. While it is held, AGENTDESK_LOCK_HELD=1 is
# exported, so a command run under the lock that asks for it again goes ahead instead of waiting for itself.

_lock_dir=${VERIFY_LOCK_DIR:-${TMPDIR:-/tmp}/agentdesk-verify.lock}
_lock_mine=no

lock_acquire() {
  [ -z "${AGENTDESK_LOCK_HELD:-}" ] || return 0
  local holder
  until mkdir "$_lock_dir" 2>/dev/null; do
    holder=$(cat "$_lock_dir/pid" 2>/dev/null || true)
    if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then rm -rf "$_lock_dir"; continue; fi
    if [ -z "$holder" ] && [ -n "$(find "$_lock_dir" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then rm -rf "$_lock_dir"; continue; fi
    sleep 2
  done
  _lock_mine=yes
  echo $$ >"$_lock_dir/pid"
  export AGENTDESK_LOCK_HELD=1
}

lock_release() {
  [ "$_lock_mine" = yes ] || return 0
  rm -rf "$_lock_dir"
  _lock_mine=no
  unset AGENTDESK_LOCK_HELD
}
