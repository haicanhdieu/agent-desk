#!/bin/bash
# `room.sh CMD...`: run CMD in the locked room of a None or Limited pod. The room is a user and network namespace whose
# only way out is the gateway's Unix socket: room-relay.pl makes its network and carries its traffic to the socket. CMD
# gets the proxy variables and the gateway's CA, and no capability (the relay keeps its own). This script only ever
# `exec`s, so as a container's command it stays PID 1 and `nsenter -t 1` enters the room.
# It never runs CMD outside the room: any step that fails prints the reason and exits 84.
# Test seams: ROOM_UNSHARE and ROOM_RELAY replace the commands, ROOM_SHARED_DIR the gateway's folder.
set -euo pipefail

fail() {
  echo "agentdesk: the network limit could not be set up: $1" >&2
  exit 84
}

# A project's env variables reach the container and ROOM_ is not a reserved name: a real locked pod takes no seam.
if [ "${AGENTDESK_LOCKED:-}" = 1 ]; then
  unset ROOM_UNSHARE ROOM_RELAY ROOM_SHARED_DIR
fi
shared="${ROOM_SHARED_DIR:-/run/agentdesk-gateway}"
unshare="${ROOM_UNSHARE:-unshare}"
relay=(perl /usr/local/lib/agentdesk/room-relay.pl)
[ -z "${ROOM_RELAY:-}" ] || relay=("$ROOM_RELAY")
drop=(setpriv --inh-caps=-all --ambient-caps=-all --bounding-set=-all --)

if [ "${1:-}" != --inside ]; then
  [ -S "$shared/proxy.sock" ] || fail "gateway socket"
  enter=("$unshare" --user --map-current-user --keep-caps --net --)
  # Tried first: a failing `exec` of it could no longer say why.
  "${enter[@]}" true || fail "namespace"
  exec "${enter[@]}" bash "$0" --inside "$@"
fi
shift

mode="$("${relay[@]}" setup)" || fail "network"
log="$(mktemp)" || fail "relay"
"${relay[@]}" relay "$mode" </dev/null >"$log" 2>&1 &
pid=$!
ready=''
for _ in {1..100}; do # at most 5 s
  # Asked before the log is read: a line written just before the relay ended is still seen.
  alive=1
  kill -0 "$pid" 2>/dev/null || alive=''
  if grep -q '^relay ready' "$log"; then
    ready=1
    break
  fi
  [ -n "$alive" ] || break
  sleep 0.05
done
if [ -z "$ready" ]; then
  cat "$log" >&2
  kill "$pid" 2>/dev/null || true
  fail "relay"
fi

cp -f -- "$shared/ca.crt" "${BROKER_CA_PATH:-}" || fail "certificate"
export HTTP_PROXY=http://127.0.0.1:3130 HTTPS_PROXY=http://127.0.0.1:3130
export http_proxy=http://127.0.0.1:3130 https_proxy=http://127.0.0.1:3130
export NO_PROXY=127.0.0.1,localhost,::1 no_proxy=127.0.0.1,localhost,::1
"${drop[@]}" true || fail "capabilities"
exec "${drop[@]}" "$@"
