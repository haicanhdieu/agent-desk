#!/usr/bin/env bash
# shellcheck shell=bash
# Memory guard for heavy commands in a pod with a fixed memory limit (docs/runbooks/runner-pod.md §5a). The pod's cgroup
# has no swap and kills every process in it at once (memory.oom.group), so one command that overflows ends the whole run
# (exit 137). The guard waits for room before a heavy command, watches the pod while it runs, and stops that one command
# before the kernel stops everything. It never raises a limit and never stops the agent. Serena is never shut down for
# good and never restarted on a schedule. As a last resort only, mem_guard_retry's second try may RESTART it once
# (scripts/serena-power.sh restart, same project): its language server's memory only grows, and a restart gives it back.
# A Serena call that fails right after a restart is retried a few seconds later.
#
#   . scripts/mem-guard.sh                                    load the functions (bash; changes no option of the caller)
#   mem_guard_run   <need_mib|auto> <command> [args…]         wait for room, run, watch; 75 = the guard stopped it
#   mem_guard_retry <need_mib|auto> <command> [args…]         the same, and after a 75 one more try with one worker
#   bash scripts/mem-guard.sh run <need_mib|auto> <command> [args…]   mem_guard_retry for a shell that cannot source
#   bash scripts/mem-guard.sh status                          one `MEM:` line
#
# With no memory limit (a laptop, no cgroup v2 files) every call just runs the command: local development is unchanged.
# Reads cgroup v2: memory.max, memory.current and memory.stat's inactive_file. Used = current - inactive_file (the
# working set the kubelet reports; cold page cache is given back before anything is killed).
#
# Environment (all optional):
#   MEM_GUARD=off               run everything unguarded
#   MEM_GUARD_KILL_PCT=92       stop the command when used memory reaches this share of the limit
#   MEM_GUARD_MAX_WAIT=300      seconds to wait for room at most
#   MEM_GUARD_STALL=10          stop waiting when used memory has not dropped for this many seconds (nothing is ending)
#   MEM_GUARD_INTERVAL=2        seconds between samples
#   MEM_GUARD_GRACE=5           seconds between TERM and KILL
#   MEM_GUARD_LOG=<file>        the sample log; default <git dir>/dev-build/mem.tsv (on the volume, never committed)
#   MEM_GUARD_CGROUP_DIR=<dir>  where the cgroup files are (default /sys/fs/cgroup; tests point it at a fake folder)
#   MEM_GUARD_PROC_DIR=<dir>    where the process files are (default /proc; tests point it at a fake folder)
#   MEM_GUARD_SERENA=off        never restart Serena
#   MEM_GUARD_SERENA_FRESH_MIB=550  what a just-started Serena holds (an estimate); a restart frees what it holds above this
#   MEM_GUARD_SERENA_EVERY=600  seconds between two restarts at least (a safety against loops, not a schedule)
#   MEM_GUARD_SERENA_POWER=<file>  the script that restarts it (default serena-power.sh beside this file)
#   MEM_GUARD_NEED_<STEP>=<mib> a budget below

# Budgets: the free memory a step should find before it starts, in MiB. They are ESTIMATES from one 4 GiB pod (run 300
# and the table in runner-pod.md §5), not measurements of every package: tune them from mem.tsv, never treat them as
# limits. A step that starts with less still runs; the kill threshold is what protects the pod.
MEM_GUARD_NEED_TYPECHECK=${MEM_GUARD_NEED_TYPECHECK:-2200}   # tsc: the web app needs about 2 GiB of heap
MEM_GUARD_NEED_LINT=${MEM_GUARD_NEED_LINT:-1200}             # eslint with type information
MEM_GUARD_NEED_VITEST=${MEM_GUARD_NEED_VITEST:-900}          # one vitest run with one or two workers
MEM_GUARD_NEED_VITE_BUILD=${MEM_GUARD_NEED_VITE_BUILD:-1200} # vite build of the web app
MEM_GUARD_NEED_PLAYWRIGHT=${MEM_GUARD_NEED_PLAYWRIGHT:-1200} # Playwright, one Chromium worker, and the Vite it starts
MEM_GUARD_NEED_STACK_UP=${MEM_GUARD_NEED_STACK_UP:-1000}     # runner-stack.sh up: Postgres, Temporal, api, worker
MEM_GUARD_NEED_OTHER=${MEM_GUARD_NEED_OTHER:-300}            # anything else (an install, fix-changed)
MEM_GUARD_EXIT=75 # EX_TEMPFAIL: "no result, try again", never a test failure

# _mg_num <file>: prints the file's first word when it is a whole number.
_mg_num() {
  local v=''
  [ -r "$1" ] || return 1
  read -r v _ <"$1" 2>/dev/null || true
  case $v in '' | *[!0-9]*) return 1 ;; esac
  printf '%s' "$v"
}

# The pod's limit in MiB; fails when there is none ("max") or no cgroup v2 file.
mem_guard_limit_mib() {
  local v
  v=$(_mg_num "${MEM_GUARD_CGROUP_DIR:-/sys/fs/cgroup}/memory.max") || return 1
  [ "$v" -gt 0 ] || return 1
  echo $((v / 1048576))
}

# Used memory in MiB: memory.current minus inactive_file.
mem_guard_used_mib() {
  local dir=${MEM_GUARD_CGROUP_DIR:-/sys/fs/cgroup} cur cold=0
  cur=$(_mg_num "$dir/memory.current") || return 1
  if [ -r "$dir/memory.stat" ]; then
    cold=$(awk '$1 == "inactive_file" { print $2; exit }' "$dir/memory.stat" 2>/dev/null)
    case $cold in '' | *[!0-9]*) cold=0 ;; esac
  fi
  [ "$cold" -le "$cur" ] || cold=$cur
  echo $(((cur - cold) / 1048576))
}

# _mg_kind <command…>: which step a command is. Only the words before the first match count, so a test name that
# holds "typecheck" does not make a vitest run a typecheck. Printed in logs instead of the command line, which may hold
# a secret.
_mg_kind() {
  local w prev=''
  for w in "$@"; do
    case $w in
      typecheck | typecheck:* | tsc | */tsc) echo typecheck; return ;;
      lint | lint:* | eslint | */eslint) echo lint; return ;;
      vitest | */vitest) echo vitest; return ;;
      playwright | */playwright) echo playwright; return ;;
      build) if [ "$prev" = vite ]; then echo vite-build; return; fi ;;
      up) case $prev in *runner-stack.sh) echo stack-up; return ;; esac ;;
    esac
    prev=$w
  done
  echo other
}

# mem_guard_need <command…>: the budget of that command's step.
mem_guard_need() {
  case $(_mg_kind "$@") in
    typecheck) echo "$MEM_GUARD_NEED_TYPECHECK" ;;
    lint) echo "$MEM_GUARD_NEED_LINT" ;;
    vitest) echo "$MEM_GUARD_NEED_VITEST" ;;
    playwright) echo "$MEM_GUARD_NEED_PLAYWRIGHT" ;;
    vite-build) echo "$MEM_GUARD_NEED_VITE_BUILD" ;;
    stack-up) echo "$MEM_GUARD_NEED_STACK_UP" ;;
    *) echo "$MEM_GUARD_NEED_OTHER" ;;
  esac
}

# The sample log's path; fails outside a git checkout when MEM_GUARD_LOG is not set.
_mg_log_file() {
  local d
  if [ -n "${MEM_GUARD_LOG:-}" ]; then echo "$MEM_GUARD_LOG"; return 0; fi
  d=$(git rev-parse --git-path dev-build 2>/dev/null) || return 1
  case $d in /*) ;; *) d=$PWD/$d ;; esac
  echo "$d/mem.tsv"
}

# Where the guard keeps its files: beside the sample log, else the temp folder.
_mg_state_dir() {
  local log
  if log=$(_mg_log_file); then dirname "$log"; else echo "${TMPDIR:-/tmp}"; fi
}

# _mg_row <event> <step> <used> <limit> <need>: one row of the sample log (with its header when the file is new).
_mg_row() {
  local log
  log=$(_mg_log_file) && mkdir -p "$(dirname "$log")" 2>/dev/null || return 0
  [ -s "$log" ] || printf 'time\tevent\tstep\tused_mib\tlimit_mib\tneed_mib\n' >>"$log" 2>/dev/null || return 0
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$@" >>"$log" 2>/dev/null || true
}

# Prints "<serena MiB> <largest other process MiB>": the resident memory of Serena (every process whose command line is
# Serena's MCP server, its proxy included, and everything they started, such as tsserver) and of the largest process
# that is not Serena's. Fails where there is no /proc.
mem_guard_serena_rss_mib() {
  local proc=${MEM_GUARD_PROC_DIR:-/proc} d cmd ours
  [ -d "$proc" ] || return 1
  for d in "$proc"/[0-9]*; do
    [ -r "$d/status" ] || continue
    cmd=$(tr '\0' ' ' <"$d/cmdline" 2>/dev/null) || cmd=''
    case $cmd in *serena*start-mcp-server*) ours=1 ;; *) ours=0 ;; esac
    awk -v pid="${d##*/}" -v ours="$ours" '/^PPid:/ { p = $2 } /^VmRSS:/ { r = $2 } END { print pid, p + 0, r + 0, ours }' "$d/status" 2>/dev/null
  done | awk '
    { parent[$1] = $2; rss[$1] = $3; if ($4 == 1) serena[$1] = 1 }
    END {
      for (grew = 1; grew;) { grew = 0; for (p in parent) if (!(p in serena) && (parent[p] in serena)) { serena[p] = 1; grew = 1 } }
      for (p in rss) { if (p in serena) s += rss[p]; else if (rss[p] > o) o = rss[p] }
      printf "%d %d\n", s / 1024, o / 1024
    }'
}

# mem_guard_restart_serena: restarts Serena through serena-power.sh (down waits for calls in flight, up waits until it
# answers; the project stays the same), at most once per MEM_GUARD_SERENA_EVERY seconds. Only mem_guard_run calls it,
# as its last resort. Prints one MEMGUARD line and logs a row. Fails (and prints nothing) when it restarted nothing.
mem_guard_restart_serena() {
  local power=${MEM_GUARD_SERENA_POWER:-} stamp last now before after limit
  [ "${MEM_GUARD_SERENA:-on}" != off ] || return 1
  [ -n "$power" ] || power="$(dirname "${BASH_SOURCE[0]}")/serena-power.sh"
  [ -f "$power" ] || return 1
  stamp="$(_mg_state_dir)/serena-restart.at"
  now=$(date +%s)
  last=$(_mg_num "$stamp") || last=0
  [ $((now - last)) -ge "${MEM_GUARD_SERENA_EVERY:-600}" ] || return 1
  before=$(mem_guard_used_mib) || before=0
  limit=$(mem_guard_limit_mib) || limit=0
  mkdir -p "$(dirname "$stamp")" 2>/dev/null || true
  echo "$now" >"$stamp" 2>/dev/null || true
  # A failure means no Serena proxy runs here (Serena is not set up): nothing to restart, nothing to report.
  bash "$power" restart >/dev/null 2>&1 || return 1
  after=$(mem_guard_used_mib) || after=$before
  [ "$after" -le "$before" ] || after=$before
  _mg_row serena-restart serena "$after" "$limit" "$((before - after))"
  echo "MEMGUARD: restarted Serena (freed ~$((before - after)) MiB); a Serena call that fails in the next seconds is retried, Serena is not gone" >&2
}

mem_guard_status() {
  local limit used
  if ! limit=$(mem_guard_limit_mib) || ! used=$(mem_guard_used_mib); then
    echo "MEM: no memory limit here (the guard runs commands as they are)"
    return 0
  fi
  echo "MEM: $used/$limit MiB used ($((used * 100 / limit))%), free $((limit - used)) MiB, commands are stopped at ${MEM_GUARD_KILL_PCT:-92}%"
}

# mem_guard_run <need_mib|auto> <command> [args…]
mem_guard_run() {
  # The shell that asked (bash 3 has no BASHPID): when it is killed, the guarded command must not outlive it.
  local _mg_caller
  _mg_caller=$(exec sh -c 'echo $PPID')
  _mg_guarded "$_mg_caller" "$@"
}
# Its body is a subshell: the traps, job control and variables below never reach the caller.
_mg_guarded() (
  caller=$1
  shift
  need=${1:-}
  shift || true
  if [ $# -eq 0 ]; then echo "usage: mem_guard_run <need_mib|auto> <command> [args…]" >&2; exit 2; fi
  # No limit, switched off, or already inside a guarded command (the outer guard watches the whole group).
  if [ "${MEM_GUARD:-on}" = off ] || [ -n "${MEM_GUARD_ACTIVE:-}" ] || ! limit=$(mem_guard_limit_mib) || ! used=$(mem_guard_used_mib); then
    "$@"
    exit $?
  fi
  kind=$(_mg_kind "$@")
  case $need in '' | auto | *[!0-9]*) need=$(mem_guard_need "$@") ;; esac
  pct=${MEM_GUARD_KILL_PCT:-92}
  max_wait=${MEM_GUARD_MAX_WAIT:-300}
  stall=${MEM_GUARD_STALL:-10}
  interval=${MEM_GUARD_INTERVAL:-2}
  grace=${MEM_GUARD_GRACE:-5}
  kill_mib=$((limit * pct / 100))

  log=''
  if log=$(_mg_log_file); then
    # Keep one older file: a long run samples every few seconds.
    if [ -n "$(find "$log" -size +4096k 2>/dev/null)" ]; then mv -f "$log" "$log.1" 2>/dev/null || true; fi
  fi
  note() { _mg_row "$1" "$kind" "$used" "$limit" "$need"; } # note <event>

  # 1. Wait for room. Heavy commands already take turns (lock.sh), so room appears only when something is still ending
  #    (a browser, a stack going down): stop waiting once used memory no longer drops.
  t0=$SECONDS
  low=$used
  low_at=$SECONDS
  while [ $((limit - used)) -lt "$need" ] && [ $((SECONDS - t0)) -lt "$max_wait" ]; do
    kill -0 "$caller" 2>/dev/null || exit 143
    if [ "$used" -lt $((low - 32)) ]; then low=$used; low_at=$SECONDS; fi
    [ $((SECONDS - low_at)) -lt "$stall" ] || break
    note wait
    sleep "$interval"
    used=$(mem_guard_used_mib) || break
  done
  # Still short, and this is the second try (the first was stopped, and fewer workers are already set): the last
  # resort. Restart Serena once, only when it holds more than any other process and what a restart gives back would
  # cover the step's estimate. Never on a first try, never on a schedule.
  if [ $((limit - used)) -lt "$need" ] && [ -n "${MEM_GUARD_LAST_RESORT:-}" ]; then
    read -r serena other <<EOF
$(mem_guard_serena_rss_mib)
EOF
    case ${serena:-}:${other:-} in
      *[!0-9:]* | :* | *:) ;;
      *)
        gain=$((serena - ${MEM_GUARD_SERENA_FRESH_MIB:-550}))
        if [ "$serena" -ge "$other" ] && [ $((limit - used + gain)) -ge "$need" ] && mem_guard_restart_serena; then
          used=$(mem_guard_used_mib) || used=0
        fi
        ;;
    esac
  fi
  if [ $((limit - used)) -lt "$need" ]; then
    echo "MEMGUARD: $kind starts with $((limit - used)) MiB free, under its $need MiB estimate (waited $((SECONDS - t0))s); it is stopped if the pod reaches $pct% ($kill_mib of $limit MiB)" >&2
  fi

  # 2. Run it as its own process group, so a stop reaches everything it started and nothing else.
  export MEM_GUARD_ACTIVE=1
  own_group=no
  if [ ! -t 0 ]; then
    set -m # a background job of a shell with job control is its own group; on a terminal it could not read input
    own_group=yes
  fi
  "$@" <&0 &
  job=$!
  set +m
  signal_job() { # signal_job <signal>
    if [ "$own_group" = yes ]; then kill "-$1" -- "-$job" 2>/dev/null || kill "-$1" "$job" 2>/dev/null; else kill "-$1" "$job" 2>/dev/null; fi
  }
  stop_job() {
    local until
    signal_job TERM
    until=$((SECONDS + grace))
    while kill -0 "$job" 2>/dev/null && [ "$SECONDS" -lt "$until" ]; do sleep 0.2; done
    signal_job KILL
  }
  trap 'stop_job; exit 143' TERM HUP
  trap 'stop_job; exit 130' INT

  note start
  killed=no
  next=0
  while kill -0 "$job" 2>/dev/null; do
    if ! kill -0 "$caller" 2>/dev/null; then stop_job; exit 143; fi
    if [ "$SECONDS" -ge "$next" ]; then
      next=$((SECONDS + interval))
      if used=$(mem_guard_used_mib); then
        note sample
        if [ "$used" -ge "$kill_mib" ]; then
          killed=yes
          note kill
          stop_job
          break
        fi
      fi
    fi
    sleep 0.25
  done
  wait "$job" 2>/dev/null
  rc=$?
  if [ "$killed" = yes ]; then
    echo "MEMGUARD: stopped $kind at $used/$limit MiB ($((used * 100 / limit))% of the pod, limit $pct%): no result, not a failure of the command${log:+. Samples: $log}" >&2
    exit "$MEM_GUARD_EXIT"
  fi
  used=$(mem_guard_used_mib) || used=0
  note "end:$rc"
  exit "$rc"
)

# mem_guard_retry <need_mib|auto> <command> [args…]: mem_guard_run, and when the guard stopped the command, one more
# try with one worker (vitest: VITEST_MAX_WORKERS=1 --pool=forks; Playwright: --workers=1). Only that second try may
# restart Serena, when it still lacks room after waiting (mem_guard_run, last resort). A second stop returns 75
# with a MEMGUARD line: the caller reports "no result (memory)", never a failed test.
mem_guard_retry() {
  local need=${1:-} rc kind
  shift || true
  mem_guard_run "$need" "$@"
  rc=$?
  [ "$rc" -eq "$MEM_GUARD_EXIT" ] || return "$rc"
  kind=$(_mg_kind "$@")
  case $kind in
    vitest) set -- "$@" --pool=forks ;;
    playwright) set -- "$@" --workers=1 ;;
  esac
  echo "MEMGUARD: trying $kind once more with one worker" >&2
  (
    export VITEST_MAX_WORKERS=1 E2E_WORKERS=1 MEM_GUARD_LAST_RESORT=1
    mem_guard_run "$need" "$@"
  )
  rc=$?
  if [ "$rc" -eq "$MEM_GUARD_EXIT" ]; then
    echo "MEMGUARD: $kind was stopped for memory twice: no result (memory), not a test failure" >&2
  fi
  return "$rc"
}

# Run as a command (not sourced).
if [ "${BASH_SOURCE[0]:-}" = "$0" ]; then
  case ${1:-} in
    run)
      shift
      if [ $# -lt 2 ]; then echo "usage: mem-guard.sh run <need_mib|auto> <command> [args…]" >&2; exit 2; fi
      # An agent's shell resets between tool calls: in a capped pod load pnpm's PATH and the caps, as pod-lock.sh does.
      if mem_guard_limit_mib >/dev/null 2>&1 && [ -f "$(dirname "$0")/runner-env.sh" ]; then
        # shellcheck source=scripts/runner-env.sh
        . "$(dirname "$0")/runner-env.sh"
      fi
      mem_guard_retry "$@"
      exit $?
      ;;
    status) mem_guard_status ;;
    *) echo "usage: mem-guard.sh run <need_mib|auto> <command> [args…] | status" >&2; exit 2 ;;
  esac
fi
