#!/usr/bin/env bash
# Local Serena (semantic code tools) for ./claude.sh on a developer Mac. claude.sh runs this before it starts claude.
# One Serena server per checkout, shared by every Claude session in it: if the checkout's server is already running it
# is reused, otherwise it is started. Claude Code then connects to it over HTTP (127.0.0.1 only), registered for this
# checkout, so other folders do not get Serena. Idempotent: finished steps are skipped.
#   local-serena.sh          start the server if needed, then register it (claude.sh does this)
#   local-serena.sh --stop   stop this checkout's server
# Pins match scripts/runner-serena.sh (the Linux runner pod); bump them together. No hooks: Serena's hooks are alpha.
set -euo pipefail

SERENA_VERSION=2.1.0 # PyPI serena-agent
UV_PYTHON=3.12 # interpreter uv provisions for the Serena tool environment
SERENA_LANGUAGE=typescript # language server for this repo; Serena finds none on its own and then every symbol query is empty

step() { echo "==> local-serena: $*"; }

if ! root="$(git rev-parse --show-toplevel 2>/dev/null)"; then
  echo "local-serena: not a git checkout, so there is no project for Serena" >&2
  exit 1
fi
state="$root/.serena"
pidfile="$state/server.pid"
logfile="$state/server.log"
# A port per checkout, from the path, so two checkouts (or a worktree) never share a server. Range 24000-24999.
port=$((24000 + $(printf '%s' "$root" | cksum | cut -d' ' -f1) % 1000))
url="http://127.0.0.1:$port/mcp"

# Serena's pid for this checkout, if its server is up on our port; empty otherwise.
running_pid() {
  local pid cmd
  [ -f "$pidfile" ] || return 0
  pid="$(cat "$pidfile" 2>/dev/null || true)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || return 0
  cmd="$(ps -o command= -p "$pid" 2>/dev/null || true)"
  case "$cmd" in *start-mcp-server*"--port $port"*) printf '%s' "$pid" ;; esac
}

if [ "${1:-}" = "--stop" ]; then
  pid="$(running_pid)"
  if [ -z "$pid" ]; then
    step "no Serena server running for this checkout"
  else
    kids="$(pgrep -P "$pid" || true)"
    # shellcheck disable=SC2086 # kids is a list of pids
    kill -TERM "$pid" $kids 2>/dev/null || true
    # Uvicorn waits for open client connections (a live Claude session holds one), so TERM can leave it hanging.
    for _ in $(seq 1 10); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
    if kill -0 "$pid" 2>/dev/null; then
      kill -KILL "$pid" 2>/dev/null || true
      step "server (pid $pid) did not exit on TERM; killed it"
    fi
    rm -f "$pidfile"
    step "stopped Serena server (pid $pid)"
  fi
  exit 0
fi

if ! command -v uv >/dev/null 2>&1; then
  echo "local-serena: uv is not on PATH; install uv (https://docs.astral.sh/uv/) to use Serena" >&2
  exit 1
fi

step "serena-agent $SERENA_VERSION"
# `uv tool list` prints "serena-agent v2.1.0" (exact line match; `serena --version` prints "Serena 2.1.0").
tools="$(uv tool list 2>/dev/null || true)"
if printf '%s\n' "$tools" | grep -qxF "serena-agent v$SERENA_VERSION"; then
  echo "already installed"
else
  uv tool install --reinstall --python "$UV_PYTHON" "serena-agent==$SERENA_VERSION"
fi
# Absolute path: the server is started with the PATH this script has, and Claude Code runs nothing from it.
serena_bin="$(uv tool dir --bin)/serena"

step "language server ($SERENA_LANGUAGE, .serena/project.yml)"
# Without a language server `find_symbol` and friends return [] and the agent falls back to grep. Serena writes
# `language_servers: []` when it starts on an unconfigured project, so fix that case too.
project_yml="$state/project.yml"
if [ ! -f "$project_yml" ]; then
  "$serena_bin" project create "$root" --language "$SERENA_LANGUAGE"
elif grep -qx 'language_servers: \[\]' "$project_yml"; then
  sed -i '' "s/^language_servers: \[\]\$/language_servers: [$SERENA_LANGUAGE]/" "$project_yml"
else
  echo "already configured"
fi

step "keep .serena/ out of git"
if exclude="$(git rev-parse --git-path info/exclude 2>/dev/null)"; then
  mkdir -p "$(dirname "$exclude")"
  grep -qxF '.serena/' "$exclude" 2>/dev/null || echo '.serena/' >>"$exclude"
fi

step "server on $url"
pid="$(running_pid)"
if [ -n "$pid" ]; then
  echo "already running (pid $pid)"
else
  rm -f "$pidfile"
  if nc -z 127.0.0.1 "$port" 2>/dev/null; then
    echo "local-serena: port $port is taken by something else; set another port or free it" >&2
    exit 1
  fi
  # nohup and </dev/null: the server outlives this script and the terminal that started it.
  nohup "$serena_bin" start-mcp-server --transport streamable-http --host 127.0.0.1 --port "$port" \
    --context claude-code --agent-interface tools --project "$root" \
    --enable-web-dashboard false --open-web-dashboard false >"$logfile" 2>&1 </dev/null &
  pid=$!
  echo "$pid" >"$pidfile"
  for _ in $(seq 1 60); do
    nc -z 127.0.0.1 "$port" 2>/dev/null && break
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  if ! nc -z 127.0.0.1 "$port" 2>/dev/null; then
    echo "local-serena: server did not start; last lines of $logfile:" >&2
    tail -5 "$logfile" >&2 || true
    rm -f "$pidfile"
    exit 1
  fi
  echo "started (pid $pid)"
fi

step "register with Claude Code (this checkout, $url)"
# The user-scope stdio entry from earlier versions would start a server per session, so it goes.
claude mcp remove --scope user serena >/dev/null 2>&1 || true
# `claude mcp get` shows "  Scope:", "  Type:" and "  URL:" lines; all must match, or the entry is replaced.
got="$(cd "$root" && claude mcp get serena 2>/dev/null || true)"
if printf '%s\n' "$got" | grep -qxF "  URL: $url" &&
  printf '%s\n' "$got" | grep -qxF "  Type: http" &&
  printf '%s\n' "$got" | grep -q '^  Scope: Local'; then
  echo "already registered"
else
  (cd "$root" && claude mcp remove --scope local serena >/dev/null 2>&1 || true)
  (cd "$root" && claude mcp add --transport http --scope local serena "$url")
fi
step "ready"
