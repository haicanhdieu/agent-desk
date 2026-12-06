#!/usr/bin/env bash
# Stop or start Serena's server behind scripts/serena-mcp-proxy.mjs, without losing the MCP connection.
#
#   bash scripts/serena-power.sh down     stop Serena (frees about 1 GB); waits until it is gone
#   bash scripts/serena-power.sh up       start it again; waits until it is ready
#   bash scripts/serena-power.sh restart  down, then up: a fresh Serena (use when its symbol calls return [] or {} for code that exists)
#   bash scripts/serena-power.sh status   prints "up" or "down"
#
# `down` is only for a test or verification step that reads no code. Any Serena call while it is down starts it again by
# itself, so a code role never has to do anything. Never kill the Serena process directly: see .agent/code-tools.md.
set -euo pipefail

dir="${SERENA_PROXY_DIR:-$HOME/.serena/proxy}"
want="${1:-}"
case "$want" in
  down | up | status) ;;
  restart)
    bash "$0" down && exec bash "$0" up
    ;;
  *)
    echo "usage: serena-power.sh <down|up|restart|status>" >&2
    exit 64
    ;;
esac

# Proxies of live sessions: a <pid>.state file whose pid is still a serena-mcp-proxy process.
pids=()
for f in "$dir"/*.state; do
  [ -e "$f" ] || continue
  pid="$(basename "$f" .state)"
  if kill -0 "$pid" 2>/dev/null; then pids+=("$pid"); else rm -f "$f"; fi
done
if [ "${#pids[@]}" -eq 0 ]; then
  echo "serena-power: no Serena proxy is running (Serena is not set up on this pod, or its session ended)" >&2
  exit 1
fi

state() { cat "$dir/$1.state" 2>/dev/null || echo down; }

if [ "$want" = status ]; then
  for pid in "${pids[@]}"; do state "$pid"; done | sort -u | paste -sd, -
  exit 0
fi

[ "$want" = down ] && sig=USR1 || sig=USR2
for pid in "${pids[@]}"; do
  [ "$(state "$pid")" = "$want" ] && continue
  kill -"$sig" "$pid"
  for _ in $(seq 1 120); do
    [ "$(state "$pid")" = "$want" ] && break
    sleep 0.5
  done
  if [ "$(state "$pid")" != "$want" ]; then
    echo "serena-power: proxy $pid did not reach '$want' in 60 s" >&2
    exit 1
  fi
done
echo "serena: $want"
