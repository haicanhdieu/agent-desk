#!/bin/bash
# Runner entrypoint (ADR-0107). Env: REPO_CLONE_URL (holds a token), GH_TOKEN (same token, set by the
# provider adapter so `gh` works), CHECKOUT_REF, PROMPT, BOT_NAME, BOT_EMAIL, SETUP_SCRIPT
# (optional), SETUP_TIMEOUT_SECONDS (digits, else 600), RUN_MODE (`setup_test` opens an idle shell instead of the agent; `resume` continues a saved session on the run volume), AGENT (a folder
# under agents/ with a commands.sh, default claude), RESUME_NOTE (optional, resume only: untrusted ticket text; written to $HOME/.agentdesk/resume-note.txt and never put in a command line, the first prompt is a fixed frame that names the file),
# RUN_CONTINUE (optional, resume only: `1` after an auto requeue; the agent gets a fixed prompt to carry on),
# AGENT_CREDENTIAL_FILE (optional secret, a pasted credentials file; only prepare.sh of the kind reads it, then it is unset),
# AGENT_CREDENTIAL_VERSION (optional, non-secret), AGENT_MODEL (optional, passed to the agent as --model), ANTHROPIC_BASE_URL (optional custom API
# address, only its origin is printed; resolved again at pod start and refused when non-public, exit 80), and CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY. AGENTDESK_BROKER_HOSTS (optional, with a
# broker proxy: comma list of host:port that go through the broker, empty means none) and AGENTDESK_EGRESS_ALLOW_CIDRS
# (optional, ranges the pod proxy may dial) switch on the pod proxy; exit 83 when it cannot start. AGENTDESK_LOCKED=1 (set
# by the job for a None or Limited pod, where room.sh has already set the proxy variables) starts no pod proxy, exports
# NODE_USE_ENV_PROXY=1 and takes the CA certificate from BROKER_CA_PATH. AGENTDESK_REPO_DIR, AGENTDESK_LIB_DIR,
# AGENTDESK_HOME_SKEL and AGENTDESK_RUN_DIR (default /run/agentdesk, the in-memory volume that holds the `stop` and
# `agent-exit` files) are test seams. RUN_PHASE (optional; fresh start only): `prepare` clones, installs tools, runs the
# setup script, marks the workspace prepared and exits (the job's setup init container); `agent` skips those steps when the
# workspace is prepared and starts the agent; unset is the single-container flow (and resume). AGENTDESK_PLUGINS_IN_SETUP=1
# (set by the job on both containers, only for a run with no Setup only secrets whose agent installs plugins without
# running code): the plugins step runs in `prepare`, before the setup script; otherwise it runs in `agent`, never in
# `prepare`, which may hold those secrets. Untrusted values are only ever expanded as quoted values, never evaluated.
# No `set -x`: the clone URL is a secret.
set -euo pipefail

REPO_DIR="${AGENTDESK_REPO_DIR:-/workspace/repo}"
LIB_DIR="${AGENTDESK_LIB_DIR:-/usr/local/lib/agentdesk}"
HOME_SKEL="${AGENTDESK_HOME_SKEL:-/usr/local/share/agentdesk/home-skel}"
RUN_DIR="${AGENTDESK_RUN_DIR:-/run/agentdesk}"

# The phase only means something on a fresh start; any other value is the single-container flow.
run_phase="${RUN_PHASE:-}"
case "$run_phase" in prepare | agent) ;; *) run_phase='' ;; esac
if [ "${RUN_MODE:-}" = resume ]; then run_phase=''; fi
plugins_in_setup=0
if [ "${AGENTDESK_PLUGINS_IN_SETUP:-}" = 1 ]; then plugins_in_setup=1; fi

# HOME may be on the per-run volume (empty on the first start): create it and fill in the baked files without
# overwriting anything already there (a resumed run keeps its own settings and conversation).
mkdir -p "$HOME"
if [ -d "$HOME_SKEL" ]; then
  cp -R -n "$HOME_SKEL/." "$HOME/" || true
fi

# Tools installed at pod start are linked here (install-tools.mjs); a resumed pod finds them on the volume too.
export PATH="$HOME/.agentdesk/bin:$PATH"

# The one place agentdesk-status and the hooks read state from; the job spec and the image set it, this is the fallback.
export AGENTDESK_STATE_DIR="${AGENTDESK_STATE_DIR:-$HOME/.agentdesk}"

# Memory caps from the pod's cgroup v2 limits, exported before setup and tmux, so every shell the agent opens has them
# (Node, vitest and libuv size themselves from the host's memory and CPU count, not the pod's; a pod over its limit is
# OOM-killed whole). Only variables those tools read natively; a value the job set wins; no limit changes nothing. Same
# formula as scripts/runner-env.sh. AGENTDESK_CGROUP_DIR is a test seam. File contents are only matched as digits.
cg_dir="${AGENTDESK_CGROUP_DIR:-/sys/fs/cgroup}"
cg_a='' cg_b='' cg_cpus=''
read -r cg_a cg_b 2>/dev/null < "$cg_dir/cpu.max" || true
if [[ "$cg_a" =~ ^[1-9][0-9]{0,11}$ && "$cg_b" =~ ^[1-9][0-9]{0,11}$ ]]; then cg_cpus=$(((cg_a + cg_b - 1) / cg_b)); fi
cg_a=''
read -r cg_a 2>/dev/null < "$cg_dir/memory.max" || true
if [[ "$cg_a" =~ ^[1-9][0-9]{0,15}$ ]]; then
  cg_mib=$((cg_a / 1048576))
  cg_heap=$((cg_mib - 1536)) # the agent and what always runs beside it; tsc needs about 2 GiB
  [ "$cg_heap" -ge 1024 ] || cg_heap=1024
  [ "$cg_heap" -le 4096 ] || cg_heap=4096
  cg_workers=2
  if [ "$cg_mib" -lt 6144 ]; then cg_workers=1; elif [ "$cg_mib" -ge 12288 ]; then cg_workers=4; fi
  if [ -n "$cg_cpus" ] && [ "$cg_cpus" -lt "$cg_workers" ]; then cg_workers=$cg_cpus; fi
  case "${NODE_OPTIONS:-}" in
    *--max-old-space-size=*) ;;
    *) export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=$cg_heap" ;;
  esac
  export VITEST_MAX_WORKERS="${VITEST_MAX_WORKERS:-$cg_workers}"
fi
if [ -n "$cg_cpus" ]; then
  cg_uv=$cg_cpus
  [ "$cg_uv" -ge 2 ] || cg_uv=2
  [ "$cg_uv" -le 4 ] || cg_uv=4
  export UV_THREADPOOL_SIZE="${UV_THREADPOOL_SIZE:-$cg_uv}"
fi
unset cg_dir cg_a cg_b cg_cpus cg_mib cg_heap cg_workers cg_uv

# The credential broker's run CA (ADR 0107): the job mounts the CA certificate at $RUN_DIR/broker-ca.crt. When it is
# there, the system roots plus that CA become one bundle ($RUN_DIR/ca-bundle.crt), and the tools that read their own CA
# setting are pointed at it, so TLS through the broker verifies. Nothing changes without the file. The paths are fixed
# (AGENTDESK_SYSTEM_CA_BUNDLE is a test seam); no value from outside is used. A bundle that cannot be built ends the pod.
# A locked pod has the gateway's CA instead, where room.sh copied it: BROKER_CA_PATH, which only the job sets there.
ca_cert="$RUN_DIR/broker-ca.crt"
if [ "${AGENTDESK_LOCKED:-}" = 1 ]; then
  ca_cert="${BROKER_CA_PATH:-$ca_cert}"
  export NODE_USE_ENV_PROXY=1
fi
if [ -s "$ca_cert" ]; then
  ca_bundle="$RUN_DIR/ca-bundle.crt"
  if ! { cat -- "${AGENTDESK_SYSTEM_CA_BUNDLE:-/etc/ssl/certs/ca-certificates.crt}" &&
    printf '\n' && cat -- "$ca_cert" && printf '\n'; } > "$ca_bundle.tmp" 2> /dev/null ||
    ! mv -f -- "$ca_bundle.tmp" "$ca_bundle" 2> /dev/null; then
    rm -f -- "$ca_bundle.tmp" 2> /dev/null || true
    echo 'agentdesk: run CA bundle failed'
    exit 81
  fi
  export SSL_CERT_FILE="$ca_bundle" GIT_SSL_CAINFO="$ca_bundle" CURL_CA_BUNDLE="$ca_bundle" \
    NODE_EXTRA_CA_CERTS="$ca_bundle" REQUESTS_CA_BUNDLE="$ca_bundle"
  unset ca_bundle
fi
unset ca_cert

# Direct egress (ADR 0107): with a broker proxy and AGENTDESK_BROKER_HOSTS set (even empty), tools talk to a loopback
# proxy (pod-proxy.mjs) that sends the listed hosts to the broker and dials the rest itself. It runs in a restart loop
# with its output discarded, and takes the broker URL from HTTPS_PROXY, so it starts before the export below. broker_url
# is not exported; the broker wait further down still probes the broker. The proxy gets 16 threads, whatever the cap
# above gave the pod: each DNS lookup holds one, and a slow name must not stall the other calls.
# (AGENTDESK_POD_PROXY_PORT is a test seam.)
broker_url="${HTTPS_PROXY:-${https_proxy:-}}"
# Never in a locked pod: the room's relay already is the proxy on that port.
if [ "${AGENTDESK_LOCKED:-}" != 1 ] && [ -n "$broker_url" ] && [ -n "${AGENTDESK_BROKER_HOSTS+set}" ]; then
  proxy_port="${AGENTDESK_POD_PROXY_PORT:-3130}"
  (
    proxy_pid=''
    trap '[ -z "$proxy_pid" ] || kill "$proxy_pid" 2> /dev/null; exit 0' TERM
    while :; do
      AGENTDESK_POD_PROXY_PORT="$proxy_port" UV_THREADPOOL_SIZE=16 node "$LIB_DIR/pod-proxy.mjs" &
      proxy_pid=$!
      wait "$proxy_pid" || true
      sleep 1
    done
  ) < /dev/null > /dev/null 2>&1 &
  pod_proxy_loop=$!
  # For the setup container and the tests, where nothing else stops the loop. It does not change the exit code.
  trap 'kill "$pod_proxy_loop" 2> /dev/null || true' EXIT
  proxy_began=$SECONDS
  until (exec 3<> /dev/tcp/127.0.0.1/$proxy_port) 2> /dev/null; do
    if [ $((SECONDS - proxy_began)) -ge 30 ]; then
      echo 'agentdesk: pod proxy failed to start'
      exit 83
    fi
    sleep 0.1
  done
  export HTTPS_PROXY="http://127.0.0.1:$proxy_port" https_proxy="http://127.0.0.1:$proxy_port"
  unset proxy_began proxy_port
fi

# The agent kind is a folder name under $LIB_DIR/agents/ (one folder per plugin runner dir, laid out by the Dockerfile):
# the allowlist is "has agents/<kind>/commands.sh". The value must look like a folder name and is never used as a path
# otherwise.
AGENT_DIR="${AGENT:-claude}"
if [[ ! "$AGENT_DIR" =~ ^[a-z][a-z0-9-]*$ ]] || [ ! -f "$LIB_DIR/agents/$AGENT_DIR/commands.sh" ]; then
  echo 'agentdesk: unsupported agent' >&2
  exit 2
fi
# shellcheck source=/dev/null
. "$LIB_DIR/agents/$AGENT_DIR/commands.sh"

# One launch line per agent start, always the first log line (BR-52; fresh and resume; not setup_test, where no agent
# runs): the agent, its model, its effort (default when unset) and the
# origin of its API address. Values are only printed with printf '%s', and only the characters of a model id and an
# address (letters, digits and . _ : / @ [ ] + -) are kept; anything else (control characters, C1 bytes, spaces) becomes
# ?, so a value cannot forge a marker line. The origin is scheme://host[:port] only: a value that does not have that
# exact shape (userinfo, odd scheme, empty host) prints as default, so no credential reaches the log.
if [ "${RUN_MODE:-}" != setup_test ]; then
  # A kind's commands.sh may define agent_endpoint (prints the address); otherwise AGENT_ENDPOINT_URL names it.
  endpoint_url="${AGENT_ENDPOINT_URL:-}"
  if declare -F agent_endpoint > /dev/null; then endpoint_url="$(agent_endpoint)"; fi
  # The line is for the container that starts the agent; the address check below runs in both containers.
  if [ "$run_phase" != prepare ]; then
    launch_model="${AGENT_MODEL:-default}"
    # A kind's commands.sh may define agent_launch_model (prints the model as the person chose it, without a prefix the
    # runner adds for its own use).
    if declare -F agent_launch_model > /dev/null; then launch_model="$(agent_launch_model)"; fi
    [ -n "$launch_model" ] || launch_model=default
    # AGENT_EFFORT is a closed-list level the worker validated; it is sanitised like the model all the same.
    launch_effort="${AGENT_EFFORT:-default}"
    launch_endpoint=default
    if [ -n "$endpoint_url" ] && [[ "$endpoint_url" == *://* ]]; then
      endpoint_scheme="${endpoint_url%%://*}"
      endpoint_rest="${endpoint_url#*://}"
      endpoint_rest="${endpoint_rest%%[/?#]*}"
      if [[ "$endpoint_scheme" =~ ^[A-Za-z][A-Za-z0-9+.-]*$ ]] &&
        [[ "$endpoint_rest" =~ ^([A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])(:[0-9]+)?$ ]]; then
        launch_endpoint="$endpoint_scheme://$endpoint_rest"
      fi
    fi
    printf 'agentdesk: agent %s model %s effort %s endpoint %s\n' "$AGENT_DIR" "${launch_model//[!A-Za-z0-9._:\/@+\[\]-]/?}" \
      "${launch_effort//[!A-Za-z0-9._:\/@+\[\]-]/?}" \
      "${launch_endpoint//[!A-Za-z0-9._:\/@+\[\]-]/?}"
  fi

  # Pod-start check of the custom API address (all agents; fresh and resume): the name is resolved again here and the
  # agent is not started when it points at a private, loopback, link-local or other non-public address. The address goes
  # to the helper in the environment, never in argv, and is never printed. A missing or failing helper refuses too.
  # A name can change its answer after this check (DNS rebinding); only an egress rule on the pod closes that window.
  if [ -n "$endpoint_url" ]; then
    if ! AGENTDESK_GUARD_URL="$endpoint_url" node "$LIB_DIR/agents/endpoint-guard.mjs" </dev/null; then
      echo 'agentdesk: agent address refused (not a public address)'
      exit 80
    fi
  fi
fi

# Helpers for the optional agents/<kind>/prepare.sh (sourced below, after the launch line; its output is discarded).
# write_credential_file DEST: writes the secret AGENT_CREDENTIAL_FILE to DEST byte for byte, mode 0600 from creation.
write_credential_file() {
  mkdir -p "$(dirname -- "$1")"
  (umask 077 && printf '%s' "${AGENT_CREDENTIAL_FILE-}" > "$1")
  chmod 0600 "$1"
}
# credential_version_changed: true on first start (nothing recorded) or when the non-secret AGENT_CREDENTIAL_VERSION
# differs from the value recorded under $HOME/.agentdesk/ after the last successful prepare.
credential_version_changed() {
  local recorded
  [ -f "$HOME/.agentdesk/credential-version" ] || return 0
  recorded="$(cat -- "$HOME/.agentdesk/credential-version")"
  [ "$recorded" != "${AGENT_CREDENTIAL_VERSION-}" ]
}
# credential_import_failed: ends the pod with the fixed reason and a distinct exit code, never the CLI's output.
# The message goes to fd 4 (the real stdout), because prepare.sh's own output is discarded.
CREDENTIAL_IMPORT_FAILED_EXIT_CODE=77
credential_import_failed() {
  echo 'agentdesk: the agent credential could not be imported' >&4
  exit "$CREDENTIAL_IMPORT_FAILED_EXIT_CODE"
}

# A rotating workspace token lives in a mounted file (AGENTDESK_TOKEN_FILE). git reads it through the credential helper
# on every call. Without the file, REPO_CLONE_URL / GH_TOKEN carry the token.
if [ -n "${AGENTDESK_TOKEN_FILE:-}" ]; then
  git config --global credential.helper "$LIB_DIR/git-credential-agentdesk"
fi

# Every other CLI reads its token from an env var: token-env.sh exports the file's token under the names in
# AGENTDESK_CLI_TOKEN_ENV. Sourced here so the agent, its tmux session and the attached terminal have them, and through
# BASH_ENV (/etc/profile.d and /etc/bash.bashrc in the image) again in every new shell, which sees a rotated token.
export BASH_ENV="$LIB_DIR/shell/token-env.sh"
# shellcheck source=shell/token-env.sh
. "$BASH_ENV"

# Git identity of the repo (run in the repo dir; fresh and resumed pods both call it, so a volume first started under an
# older config is corrected on resume). The run's commits are authored and committed by the person who triggered the run
# (RUN_AUTHOR_NAME / RUN_AUTHOR_EMAIL, plain values chosen by the worker); without both, the bot as before. The bot
# reaches the commits as a Co-Authored-By trailer through a prepare-commit-msg hook copied into the repo's own hooks
# dir (core.hooksPath is not touched, so the repo's other hooks keep running; a repo that sets its own core.hooksPath,
# for example husky, runs its hooks and skips the trailer, while author and committer stay right). A prepare-commit-msg
# the repo shipped is kept as prepare-commit-msg.repo and run by ours. Values are only ever passed as quoted argv elements.
install_commit_hook() {
  local src="$LIB_DIR/hooks/prepare-commit-msg" dest=.git/hooks/prepare-commit-msg
  mkdir -p .git/hooks
  # Our own copy (an older one on a surviving volume) is replaced; any other file is the repo's and is kept.
  if [ -e "$dest" ] && ! grep -q '^# agentdesk-commit-trailer-hook' "$dest" && [ ! -e "$dest.repo" ]; then
    mv "$dest" "$dest.repo"
  fi
  cp "$src" "$dest"
  chmod 0755 "$dest"
}

apply_git_identity() {
  local name email
  name="${RUN_AUTHOR_NAME:-}"
  email="${RUN_AUTHOR_EMAIL:-}"
  if [ -z "$name" ] || [ -z "$email" ]; then
    name="${BOT_NAME:-agentdesk}"
    email="${BOT_EMAIL:-agentdesk@users.noreply.github.com}"
  fi
  git config user.name "$name"
  git config user.email "$email"
  install_commit_hook
  echo "agentdesk: git identity $name $email"
}

# Plugins phase (ADR-0107): the kind's optional plugins.sh installs the agent's own plugins (Claude Code plugins for
# claude). It is sourced here and needs LIB_DIR, REPO_DIR, run_plugin_cmd, plugin_timeout, plugin_admit and plugin_refused. The repo's settings are untrusted: the kind
# validates them, passes values to its CLI only as separate argv elements, and a failure only warns. Plugin output is
# prefixed with "plugin| " (read line by line, so a partial last line cannot join a marker line), and the addresses in
# it are masked, since a source address may hold credentials.
# prefix_lines PREFIX: copies stdin to stdout line by line (a final line without a newline is kept, CR is stripped),
# each line starting with PREFIX, so piped command output cannot form a marker line. U+2028 and U+2029 become spaces:
# the log reader (node:readline) ends a line at them too. (A process that writes to /proc/1/fd/1 directly bypasses the
# prefix; the worker takes the last result marker, not the first.)
prefix_lines() {
  local line
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line//$'\r'/}"
    line="${line//$'\xe2\x80\xa8'/ }"
    printf '%s%s\n' "$1" "${line//$'\xe2\x80\xa9'/ }"
  done
}

# mask_addresses: replaces `scheme://…` and `user@host:path` with ***. A scheme address is masked through its last @, so
# a password with a space or a quote goes too. LC_ALL=C: bytes that are not UTF-8 must not stop a match.
mask_addresses() {
  LC_ALL=C sed -E \
    -e 's#[A-Za-z][A-Za-z0-9+.-]*://(.*@)?[^[:space:]]*#***#g' \
    -e 's#[A-Za-z0-9_][A-Za-z0-9_.-]*@[A-Za-z0-9][A-Za-z0-9.-]*:[^[:space:]]+#***#g'
}

# The phase's limits: each command gets 120 s, all of them together PLUGIN_TOTAL_SECONDS, and at most PLUGIN_MAX
# plugins are installed. job-spec.ts allows for these in a setup test's deadline. AGENTDESK_PLUGIN_TOTAL_SECONDS (a test
# seam) can only lower the total: it is used only when it is 1 to 3 digits and at most 600.
PLUGIN_TOTAL_SECONDS=600
case "${AGENTDESK_PLUGIN_TOTAL_SECONDS:-}" in
  '' | *[!0-9]* | 0* | ????*) ;;
  *) if [ "$AGENTDESK_PLUGIN_TOTAL_SECONDS" -le "$PLUGIN_TOTAL_SECONDS" ]; then PLUGIN_TOTAL_SECONDS="$AGENTDESK_PLUGIN_TOTAL_SECONDS"; fi ;;
esac
PLUGIN_MAX=30
plugin_count=0
plugin_refusals=0
plugin_limit_told=0

# plugin_refused ID: the marker line of a plugin that is not tried (refused by the selector, or over the limit). At most
# PLUGIN_MAX are named, so a huge config cannot make thousands of lines and events; run_plugins sums up the rest.
plugin_refused() {
  plugin_refusals=$((plugin_refusals + 1))
  if [ "$plugin_refusals" -le "$PLUGIN_MAX" ]; then echo "agentdesk: plugin failed $1"; fi
}

# plugin_admit: counts one plugin about to be installed; fails, with the reason (said once), once PLUGIN_MAX were.
plugin_admit() {
  if [ "$plugin_count" -ge "$PLUGIN_MAX" ]; then
    if [ "$plugin_limit_told" = 0 ]; then echo "plugin| plugin limit of $PLUGIN_MAX reached"; fi
    plugin_limit_told=1
    return 1
  fi
  plugin_count=$((plugin_count + 1))
}

# plugin_timeout CMD...: runs CMD with the per-command limit, or what is left of the total one when that is less, and
# returns 124 without running it when nothing is left. As in the setup phase, `set -m` makes `timeout` a process-group
# leader, so whatever the command left running is killed with the group and cannot keep the phase's pipes open.
plugin_timeout() {
  local limit=$((plugin_deadline - SECONDS))
  if [ "$limit" -le 0 ]; then
    echo "plugin phase time limit of ${PLUGIN_TOTAL_SECONDS}s reached" >&2
    return 124
  fi
  if [ "$limit" -gt 120 ]; then limit=120; fi
  (
    set -m
    timeout -k 10 "$limit" "$@" </dev/null &
    job=$!
    wait "$job"
    rc=$?
    kill -KILL -- "-$job" 2>/dev/null
    exit "$rc"
  )
}

run_plugin_cmd() {
  local rc
  set +e
  plugin_timeout "$@" </dev/null 2>&1 | mask_addresses | prefix_lines 'plugin| '
  rc="${PIPESTATUS[0]}"
  set -e
  return "$rc"
}

run_plugins() {
  echo 'agentdesk: plugins begin'
  plugin_deadline=$((SECONDS + PLUGIN_TOTAL_SECONDS))
  if [ -f "$LIB_DIR/agents/$AGENT_DIR/plugins.sh" ]; then
    # shellcheck source=/dev/null
    . "$LIB_DIR/agents/$AGENT_DIR/plugins.sh"
  fi
  if [ "$plugin_refusals" -gt "$PLUGIN_MAX" ]; then
    echo "plugin| $((plugin_refusals - PLUGIN_MAX)) more refused plugins are not listed"
  fi
  echo 'agentdesk: plugins end'
}

if [ "${RUN_MODE:-}" = resume ]; then
  # Resume: the volume holds the repo, home and conversation. No clone, checkout, plugins or setup.
  if [ ! -f "$HOME/.agentdesk/session-started" ] || [ ! -d "$REPO_DIR/.git" ]; then
    echo 'agentdesk: resume failed (no saved session)'
    exit 79
  fi
  cd "$REPO_DIR"
  apply_git_identity
  # A volume made by an older image links its tools to a wrapper this image does not have. Never fails the resume.
  node "$LIB_DIR/install-tools.mjs" --relink </dev/null || true
  echo 'agentdesk: session resumed'
elif [ "$run_phase" = agent ] && [ -f "$AGENTDESK_STATE_DIR/prepared" ] && [ -d "$REPO_DIR/.git" ]; then
  # The init container already cloned, installed and ran the setup script on this volume.
  cd "$REPO_DIR"
  unset SETUP_SCRIPT
  setup_result=''
  { IFS= read -r setup_result < "$AGENTDESK_STATE_DIR/setup-result"; } 2> /dev/null || true
  if [ "$plugins_in_setup" = 0 ]; then run_plugins; fi
  # Setup test only: plugin code can write a result marker straight to the container log, and the worker takes the last
  # one, so the setup result (read before any plugin command) is printed again.
  if [ "${RUN_MODE:-}" = setup_test ] && { [ "$plugin_count" -gt 0 ] || [ "$plugins_in_setup" = 1 ]; } &&
    [[ "$setup_result" =~ ^agentdesk:\ setup\ (passed|timed\ out|failed\ exit=[0-9]{1,3})$ ]]; then
    echo "$setup_result"
  fi
else
  rm -f -- "$AGENTDESK_STATE_DIR/prepared" "$AGENTDESK_STATE_DIR/setup-result"
# Fresh start (not reindented to keep the diff small): clone, checkout, plugins, setup. With a setup container the
# plugins step is left to the agent container, after setup, unless plugins are in setup.
# The rule that lets this pod reach the credential broker can be applied a moment after the pod starts, and the first
# connection is refused until then. With a broker proxy set, wait until its port accepts a connection (about 30 s,
# AGENTDESK_BROKER_WAIT_SECONDS and AGENTDESK_BROKER_WAIT_MAX_SECONDS, which only lowers the 300 s cap, are test seams)
# before the clone, the first network step. Only host and port are used and printed, never the proxy's credentials. A proxy value that is not http(s)://[user:pass@]host[:port] is not waited for.
broker_proxy="$broker_url"
if [ -n "$broker_proxy" ]; then
  broker_rest="${broker_proxy#*://}"
  broker_rest="${broker_rest%%[/?#]*}"
  broker_rest="${broker_rest##*@}"
  broker_host="${broker_rest%%:*}"
  broker_port=80
  if [[ "$broker_proxy" == https://* ]]; then broker_port=443; fi
  if [[ "$broker_rest" == *:* ]]; then broker_port="${broker_rest##*:}"; fi
  if [[ "$broker_host" =~ ^[A-Za-z0-9._-]+$ && "$broker_port" =~ ^[0-9]{1,5}$ ]]; then
    case "${AGENTDESK_BROKER_WAIT_SECONDS:-}" in
      '' | *[!0-9]* | 0*) broker_wait=30 ;;
      *) broker_wait="$AGENTDESK_BROKER_WAIT_SECONDS" ;;
    esac
    # Upper bound: 300 s. AGENTDESK_BROKER_WAIT_MAX_SECONDS (a test seam) can only lower it: it is used only when it is
    # 1 to 3 digits and at most 300. A longer number string is clamped before any arithmetic can overflow.
    broker_max=300
    case "${AGENTDESK_BROKER_WAIT_MAX_SECONDS:-}" in
      '' | *[!0-9]* | ????*) ;;
      *) if [ "$AGENTDESK_BROKER_WAIT_MAX_SECONDS" -ge 1 ] && [ "$AGENTDESK_BROKER_WAIT_MAX_SECONDS" -le 300 ]; then broker_max=$((10#$AGENTDESK_BROKER_WAIT_MAX_SECONDS)); fi ;;
    esac
    if [ "${#broker_wait}" -gt 3 ] || [ "$broker_wait" -gt "$broker_max" ]; then broker_wait=$broker_max; fi
    broker_began=$SECONDS
    until timeout 2 bash -c 'exec 3<>"/dev/tcp/$1/$2"' _ "$broker_host" "$broker_port" 2> /dev/null; do
      if [ $((SECONDS - broker_began)) -ge "$broker_wait" ]; then
        echo "agentdesk: broker unreachable at $broker_host:$broker_port after ${broker_wait}s"
        exit 82
      fi
      sleep 0.25
    done
  fi
  unset broker_rest broker_host broker_port broker_wait broker_max broker_began
fi
unset broker_proxy broker_url
git clone --quiet -- "$REPO_CLONE_URL" "$REPO_DIR" 2>&1 | sed 's#://[^@/]*@#://***@#g' >&2
cd "$REPO_DIR"
apply_git_identity
if [ -n "${CHECKOUT_REF:-}" ]; then
  git fetch --quiet origin -- "$CHECKOUT_REF"
  git checkout --quiet --detach FETCH_HEAD
fi
echo "agentdesk: checkout $(git rev-parse HEAD)"
# The origin branches that exist at clone time: agentdesk-status reports only branches that are new or moved after this.
mkdir -p "$AGENTDESK_STATE_DIR"
# Written to a temp file and moved only on success: no file (nothing reported) beats an empty one (everything reported).
if git for-each-ref --format='%(objectname) %(refname:lstrip=3)' refs/remotes/origin > "$AGENTDESK_STATE_DIR/branches-baseline.tmp"; then
  mv "$AGENTDESK_STATE_DIR/branches-baseline.tmp" "$AGENTDESK_STATE_DIR/branches-baseline"
else
  rm -f "$AGENTDESK_STATE_DIR/branches-baseline.tmp"
fi

# Plugins phase (ADR-0107): see run_plugins. After checkout and before the setup script. In the prepare container only
# when the job says so: that container may hold the Setup only secrets, and an agent CLI can put an env value into a
# plugin address by itself. Otherwise the agent container installs them, after setup.
if [ "$run_phase" != prepare ] || [ "$plugins_in_setup" = 1 ]; then run_plugins; fi

# Runner tools phase (ADR 0107): CLI tools the connection plugins declare, installed into $HOME/.agentdesk/tools before
# the agent runs. The installer prints only `agentdesk: tool <name> failed` (no URL, no tool output) and exits 86, which
# ends the pod here, at the setup stage, like any setup failure.
if [ -n "${AGENTDESK_RUNNER_TOOLS:-}" ] && [ "$AGENTDESK_RUNNER_TOOLS" != '[]' ]; then
  tools_rc=0
  node "$LIB_DIR/install-tools.mjs" </dev/null || tools_rc=$?
  if [ "$tools_rc" != 0 ]; then
    exit "$tools_rc"
  fi
fi

# Setup phase (ADR-0107). SETUP_SCRIPT is untrusted text: it is only written to a file with printf '%s'
# and run as `bash <file>`; the entrypoint never evals, sources or interpolates it. Output is prefixed "setup| ".
setup_failed=0
case "${SETUP_TIMEOUT_SECONDS:-}" in
  '' | *[!0-9]* | 0*) SETUP_TIMEOUT_SECONDS=600 ;;
esac
if [ -n "${SETUP_SCRIPT:-}" ]; then
  echo 'agentdesk: setup begin'
  setup_file="$(mktemp)"
  printf '%s' "$SETUP_SCRIPT" > "$setup_file"
  set +e
  setup_started=$SECONDS
  # `set -m` makes the script's `timeout` a process-group leader, so once it returns (script done, timed out or
  # killed) whatever the script left running (`server &`) is killed with the group. That closes the pipe, so the
  # prefix filter sees EOF and the whole phase is bounded by the timeout plus the 10 s kill grace.
  (
    cd "$REPO_DIR" || exit 1
    set -m
    timeout -k 10 "$SETUP_TIMEOUT_SECONDS" bash "$setup_file" </dev/null &
    setup_job=$!
    wait "$setup_job"
    rc=$?
    kill -KILL -- "-$setup_job" 2>/dev/null
    exit "$rc"
  ) </dev/null 2>&1 | prefix_lines 'setup| '
  setup_rc="${PIPESTATUS[0]}"
  # timeout exits 137 when it had to SIGKILL a script that ignored SIGTERM after the limit.
  if [ "$setup_rc" = 137 ] && [ $((SECONDS - setup_started)) -ge "$SETUP_TIMEOUT_SECONDS" ]; then setup_rc=124; fi
  set -e
  rm -f "$setup_file"
  if [ "$setup_rc" = 0 ]; then
    setup_result='agentdesk: setup passed'
  elif [ "$setup_rc" = 124 ]; then
    setup_result='agentdesk: setup timed out'
    setup_failed=1
  else
    setup_result="agentdesk: setup failed exit=$setup_rc"
    setup_failed=1
  fi
  echo "$setup_result"
else
  echo 'agentdesk: setup skipped (no script)'
fi
# The script must not reach the agent or the terminal shell through the environment.
unset SETUP_SCRIPT

if [ "$setup_failed" = 1 ] && [ "${RUN_MODE:-}" != setup_test ]; then
  exit 78
fi

fi

# Prepare phase ends here: the workspace is marked prepared (on the volume the agent container shares) and the pod moves on.
if [ "$run_phase" = prepare ]; then
  mkdir -p "$AGENTDESK_STATE_DIR"
  printf '%s\n' "${setup_result:-}" > "$AGENTDESK_STATE_DIR/setup-result"
  : > "$AGENTDESK_STATE_DIR/prepared"
  exit 0
fi

if [ "${RUN_MODE:-}" = setup_test ]; then
  session_cmd='exec bash -l'
elif [ "${RUN_MODE:-}" = resume ]; then
  session_cmd="$AGENT_RESUME_CMD"
else
  session_cmd="$AGENT_START_CMD"
fi

# The resume note is untrusted ticket text: it goes to a file on the run volume (mode 0600) and the agent's first prompt is a
# fixed frame naming that file. The text never enters a command line, and the variable is unset so the pane never sees it.
unset AGENTDESK_RESUME_NOTE_FILE
if [ "${RUN_MODE:-}" = resume ]; then
  resume_note_file="$HOME/.agentdesk/resume-note.txt"
  mkdir -p "$HOME/.agentdesk"
  rm -f "$resume_note_file"
  if [ -n "${RESUME_NOTE:-}" ]; then
    (umask 077 && printf '%s' "$RESUME_NOTE" > "$resume_note_file")
    export AGENTDESK_RESUME_NOTE_FILE="$resume_note_file"
  fi
fi
unset RESUME_NOTE
# An auto requeue (never with a resume note): the kind's resume command adds a fixed prompt when this is set.
if [ "${RUN_MODE:-}" != resume ]; then unset RUN_CONTINUE; fi

# Per-kind preparation (not setup_test, where no agent runs): the kind's optional prepare.sh writes credential files
# from env (write_credential_file) and may end the pod with credential_import_failed. Its output is discarded, so no
# credential text can reach the log; the secret env value is unset afterwards so neither the agent nor the shell sees it.
if [ "${RUN_MODE:-}" != setup_test ]; then
  if [ -f "$LIB_DIR/agents/$AGENT_DIR/prepare.sh" ]; then
    exec 4>&1
    # shellcheck source=/dev/null
    . "$LIB_DIR/agents/$AGENT_DIR/prepare.sh" > /dev/null 2>&1
    exec 4>&-
    mkdir -p "$HOME/.agentdesk"
    if [ -n "${AGENT_CREDENTIAL_VERSION:-}" ]; then
      printf '%s' "$AGENT_CREDENTIAL_VERSION" > "$HOME/.agentdesk/credential-version"
    fi
  fi
  unset AGENT_CREDENTIAL_FILE
fi

# remain-on-exit keeps the dead pane so its exit status and scrollback can be read. It is set before new-session (same
# tmux invocation, after start-server) so a command that dies at once still leaves its pane and output behind.
# The pane runs the command through agentdesk-session, which records the agent's exit code in $RUN_DIR/agent-exit. tmux
# gets the wrapper and the fixed command as two separate arguments (run directly, no extra shell).
# set-clipboard on: tmux forwards the OSC 52 (set clipboard) sequence Claude Code prints for a mouse selection to the
# attached client; the default (external) drops it, so the copy never reaches the browser. terminal-features tells tmux
# any client terminal can take it (the browser terminal is xterm.js, whatever TERM the exec gives). The browser side
# handles only the "set" form.
# allow-passthrough on: OpenCode runs inside tmux, so it wraps its OSC 52 in tmux's passthrough envelope (ESC P tmux; ...),
# which tmux drops while this is off (the default); the copy then never reaches the browser. The browser still honours
# only a clipboard "set" within a pointer gesture.
# mouse on: with it off (the default) tmux swallows the mouse-reporting request the agent makes, so the browser terminal
# (xterm.js) never enters mouse mode and turns a wheel tick on the alternate screen into an Up/Down arrow: scrolling
# walks the prompt history and clicks do nothing. With it on, wheel and click reports reach the app (or scroll tmux's
# own scrollback). tmux sees a drag first: it passes it on only if the app asked for mouse reports, else it starts its
# own copy-mode selection; after a wheel-up on such a pane, keys go to copy-mode until the user scrolls to the bottom or
# presses q. Selecting text outside the app's mouse handling needs Shift-drag (Option-drag on Mac).
tmux start-server \; set-option -g remain-on-exit on \; \
  set-option -g set-clipboard on \; set-option -ga terminal-features '*:clipboard' \; \
  set-option -g allow-passthrough on \; set-option -g mouse on \; \
  new-session -d -s agent -x 200 -y 50 -c "$REPO_DIR" "$LIB_DIR/bin/agentdesk-session" "$session_cmd"
# Sends the agent's saved conversation (agentdesk: transcript lines) that no hook has sent yet. Best effort: a hang,
# a failure or an agent without a transcript.mjs adapter never blocks the session (docs/adr/0110-live-view-terminal-sse-transcript.md). The final flush (end_session)
# gets 15 s and a 10 s adapter budget: with many subagent sessions the 3 s default could leave the last child unexported.
transcript_flush() {
  local limit="${1:-5}" budget_ms="${2:-}"
  local adapter="$LIB_DIR/agents/$AGENT_DIR/transcript.mjs"
  [ -f "$adapter" ] || return 0
  (cd "$REPO_DIR" && { [ -z "$budget_ms" ] || export AGENTDESK_FLUSH_BUDGET_MS="$budget_ms"; } && timeout "$limit" node "$adapter" flush </dev/null >/dev/null 2>&1) || true
}

# bash as PID 1 ignores SIGTERM without a trap; the flag is checked by the loop below.
end_reason=''
trap 'end_reason=signal' TERM
if [ "${RUN_MODE:-}" != resume ] && [ "${RUN_MODE:-}" != setup_test ]; then
  mkdir -p "$HOME/.agentdesk"
  : > "$HOME/.agentdesk/session-started"
fi
echo 'agentdesk: session started'
transcript_flush

# Startup check: Claude can wait on a screen no hook reports (an API-key or login prompt, a trust dialog). If no hook has
# fired within the wait, tell the control plane a person is needed. It only covers startup: the first hook of any kind
# (hook.mjs creates $RUN_DIR/hook-seen) switches it off for the pod, so a long tool call or a long think later in the
# session never triggers it. AGENTDESK_STARTUP_WAIT_SECONDS is a test seam; anything but plain digits means 300 s.
case "${AGENTDESK_STARTUP_WAIT_SECONDS:-}" in
  '' | *[!0-9]* | 0*) startup_wait=300 ;;
  *) startup_wait="$AGENTDESK_STARTUP_WAIT_SECONDS" ;;
esac
startup_checked=0
if [ "${RUN_MODE:-}" = setup_test ]; then startup_checked=1; fi
startup_began=$SECONDS

# The entrypoint owns the end of the pod: it saves the scrollback, kills the tmux server (so stale attach clients cannot
# hold it up), prints one end line and exits. end_session REASON CODE
end_session() {
  transcript_flush 15 10000
  echo 'agentdesk: final scrollback begin'
  timeout 5 tmux capture-pane -J -p -S - -t '=agent:' 2>/dev/null || true
  echo 'agentdesk: final scrollback end'
  tmux kill-server 2>/dev/null || true
  echo "agentdesk: session ended reason=$1 code=$2"
  exit "$2"
}

# Check first, then sleep, so an already-finished session ends without a 1s delay. `sleep & wait` lets the TERM trap
# wake the loop, which then sees the flag, so SIGTERM ends the loop within about 1s: a signal that lands between the flag
# check and `wait` is only seen after the 1s sleep ends, which fits well inside the pod grace
# period. Order: stop file, agent-exit file, session gone, trap flag; then the pane-dead check stays as a
# fallback for a wrapper that could not write its file.
# The agent shares this container and can write under $RUN_DIR, so the agent-exit content is untrusted: only a regular
# file (not a link, a pipe or a directory) is read, at most 16 bytes, within 2 seconds (a pipe renamed over the file
# after the check would block the open for good, and this is PID 1), and only 1 to 3 digits count (10# keeps a leading
# zero decimal); anything else means code 1. Codes above 255 wrap like an exit status.
agent_exit_code() {
  local f="$RUN_DIR/agent-exit" content
  if [ ! -f "$f" ] || [ -L "$f" ]; then return 1; fi
  content="$(timeout 2 head -c 16 -- "$f" 2>/dev/null || true)"
  if [[ "$content" =~ ^[0-9]{1,3}$ ]]; then
    printf '%s' "$((10#$content % 256))"
  else
    printf '1'
  fi
}

while :; do
  if [ "$startup_checked" = 0 ]; then
    if [ -e "$RUN_DIR/hook-seen" ]; then
      startup_checked=1
    elif [ $((SECONDS - startup_began)) -ge "$startup_wait" ]; then
      startup_checked=1
      echo 'agentdesk: state needs_input startup -'
    fi
  fi
  if [ -e "$RUN_DIR/stop" ] || [ -L "$RUN_DIR/stop" ]; then end_session stop_request 0; fi
  if code="$(agent_exit_code)"; then end_session agent_exit "$code"; fi
  if ! tmux has-session -t '=agent' 2>/dev/null; then end_session session_gone 0; fi
  if [ "$end_reason" = signal ]; then end_session signal 0; fi
  if [ "$(tmux display-message -p -t '=agent:' '#{pane_dead}' 2>/dev/null || true)" = 1 ]; then
    status="$(tmux display-message -p -t '=agent:' '#{pane_dead_status}' 2>/dev/null || true)"
    case "$status" in
      '' | *[!0-9]*) status=1 ;;
    esac
    end_session agent_exit "$((10#$status % 256))"
  fi
  sleep 1 &
  wait $! || true
done
