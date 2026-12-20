#!/usr/bin/env bash
# shellcheck shell=bash
# Memory guard for heavy commands in a pod with a fixed memory limit (docs/runbooks/runner-pod.md §5a). A run pod has no
# swap and its cgroup kills every process at once (memory.oom.group=1), so one command that overflows ends the agent and
# everything else too (exit 137). The guard waits for room, watches the pod while the command runs, and stops that one
# command (its own process group, never the caller or another job) before the kernel stops everything. It never raises
# a limit. Plain bash 3.2+ (macOS runs the tests), no other dependency.
#
#   mem-guard.sh limit                         the memory limit in MiB (exit 1: unknown)
#   mem-guard.sh used                          memory in use in MiB: current minus inactive_file (the k8s working set)
#   mem-guard.sh status                        used, limit, peak and the 5 largest processes (names only: safe to log)
#   mem-guard.sh tick                          the same on one line, for the watchdog
#   mem-guard.sh wait-headroom <MB> [--timeout S] [--stall S]  wait until limit - used >= MB; exit 0, or 75 after --timeout
#                                                  s (default 300), or once used memory has not dropped for --stall s (default 60)
#   mem-guard.sh run [--label X] [--headroom MB] [--stop-pct 92] [--retry-low] -- <command> [args…]
#       waits for headroom, runs the command as its own process group, samples memory every 2 s to the log, and when
#       the pod reaches --stop-pct of its limit stops the command (TERM, then KILL) and exits 76 with
#       "mem-guard: stopped <label> at NN% (retryable)". --retry-low tries once more with MEM_GUARD_LOW=1 (runner-env.sh
#       then sets one worker and a smaller heap). Otherwise exits with the command's code. Loads runner-env.sh (beside
#       this file) first, so the caps apply even in a shell that sourced nothing. With no memory reading (a laptop
#       without cgroup or /proc), or inside another guarded command, it just runs the command.
#
# Sources, in order: MEM_GUARD_LIMIT_MB; cgroup v2 (memory.max, memory.current, memory.stat, memory.peak); cgroup v1
# (memory/memory.limit_in_bytes, usage_in_bytes, total_inactive_file, max_usage_in_bytes); /proc/meminfo.
# The log never holds a command line (it may hold a secret), only the label.
#
# Environment (all optional):
#   MEM_GUARD_LIMIT_MB=<MiB>      the limit to use (tests)
#   MEM_GUARD_CGROUP_DIR=<dir>    the cgroup files (default /sys/fs/cgroup; tests point it at a fake folder)
#   MEM_GUARD_MEMINFO=<file>      default /proc/meminfo
#   MEM_GUARD_DIR=<dir>           the log folder; default <git common dir>/dev-build/mem, else ~/.cache/agent-desk/mem.
#                                 Never /tmp: an OOM kill wipes it.
#   MEM_GUARD_INTERVAL=2          seconds between samples (wait and run)
#   MEM_GUARD_GRACE=5             seconds between TERM and KILL
#   MEM_GUARD_WAIT_TIMEOUT=300    run: wait for headroom at most this long, then start anyway (the stop still protects)
#   MEM_GUARD_STALL=20            run: also start once used memory has not dropped for this long (nothing is ending)
#   MEM_GUARD_ENV=<file|none>     what run loads first (default runner-env.sh beside this file)
#   MEM_GUARD_LOW=1               set by --retry-low for the second try
set -u

MG_TIMEOUT_EXIT=75 # EX_TEMPFAIL: no room yet, try again
MG_STOP_EXIT=76    # the guard stopped the command: no result, retryable, not a failure of the command
MG_HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
MG_CG=${MEM_GUARD_CGROUP_DIR:-/sys/fs/cgroup}
MG_MEMINFO=${MEM_GUARD_MEMINFO:-/proc/meminfo}
MG_INTERVAL=${MEM_GUARD_INTERVAL:-2}
MG_GRACE=${MEM_GUARD_GRACE:-5}
case $MG_INTERVAL in '' | *[!0-9.]* | *.*.*) MG_INTERVAL=2 ;; esac
case $MG_GRACE in '' | *[!0-9]*) MG_GRACE=5 ;; esac

die() {
  echo "mem-guard: $1" >&2
  exit 2
}

# _num <file> [<key>]: the file's first word, or the value on its "<key> <n>" line, when it is a whole number.
_num() {
  local v='' rest=''
  [ -r "$1" ] || return 1
  if [ $# -ge 2 ]; then
    v=$(awk -v k="$2" '$1 == k { print $2; exit }' "$1" 2>/dev/null)
  else
    read -r v rest <"$1" 2>/dev/null || true
  fi
  case $v in '' | *[!0-9]*) return 1 ;; esac
  printf '%s\n' "$v"
}

mg_limit() {
  local v
  case ${MEM_GUARD_LIMIT_MB:-} in '' | *[!0-9]*) ;; *) echo "$MEM_GUARD_LIMIT_MB"; return 0 ;; esac
  if v=$(_num "$MG_CG/memory.max"); then echo $((v / 1048576)); return 0; fi
  # v1 reports "no limit" as a huge number (about 8 EiB): 16 digits or more is not a limit.
  if v=$(_num "$MG_CG/memory/memory.limit_in_bytes") && [ ${#v} -lt 16 ]; then echo $((v / 1048576)); return 0; fi
  if v=$(_num "$MG_MEMINFO" MemTotal:); then echo $((v / 1024)); return 0; fi
  return 1
}

mg_used() {
  local cur cold total avail
  if cur=$(_num "$MG_CG/memory.current"); then
    cold=$(_num "$MG_CG/memory.stat" inactive_file) || cold=0
  elif cur=$(_num "$MG_CG/memory/memory.usage_in_bytes"); then
    cold=$(_num "$MG_CG/memory/memory.stat" total_inactive_file) || cold=0
  elif total=$(_num "$MG_MEMINFO" MemTotal:) && avail=$(_num "$MG_MEMINFO" MemAvailable:); then
    echo $(((total - avail) / 1024))
    return 0
  else
    return 1
  fi
  [ "$cold" -le "$cur" ] || cold=$cur
  echo $(((cur - cold) / 1048576))
}

mg_peak() {
  local v
  if v=$(_num "$MG_CG/memory.peak"); then echo $((v / 1048576)); return 0; fi
  if v=$(_num "$MG_CG/memory/memory.max_usage_in_bytes"); then echo $((v / 1048576)); return 0; fi
  return 1
}

# The 5 largest processes as "<MiB> <name>" lines. Only the kernel's short process name, never the arguments.
mg_top() {
  if [ -r /proc/self/status ]; then
    # cat goes on past a process that ends mid-read; one awk for all of them.
    cat /proc/[0-9]*/status 2>/dev/null | awk '
      function flush() { if (n != "" && r > 0) printf "%d %s\n", r / 1024, n }
      /^Name:/ { flush(); n = $0; sub(/^Name:[ \t]*/, "", n); gsub(/[^A-Za-z0-9._:-]/, "_", n); r = 0 }
      /^VmRSS:/ { r = $2 }
      END { flush() }'
  else
    ps -axo rss=,comm= 2>/dev/null | awk '{ n = $2; sub(/.*\//, "", n); gsub(/[^A-Za-z0-9._:-]/, "_", n); printf "%d %s\n", $1 / 1024, n }'
  fi | sort -rn | head -5
}

mg_status() {
  local limit used peak
  limit=$(mg_limit) || limit=''
  used=$(mg_used) || used=''
  peak=$(mg_peak) || peak=''
  echo 'mem-guard status'
  echo "  limit: ${limit:-unknown}${limit:+ MiB}"
  if [ -n "$used" ] && [ -n "$limit" ] && [ "$limit" -gt 0 ]; then
    echo "  used:  $used MiB ($((used * 100 / limit))%), free $((limit - used)) MiB"
  else
    echo "  used:  ${used:-unknown}${used:+ MiB}"
  fi
  echo "  peak:  ${peak:-n/a}${peak:+ MiB}"
  echo '  top processes by RSS (MiB):'
  mg_top | awk '{ printf "  %6d  %s\n", $1, $2 }'
}

mg_tick() {
  local limit used peak top
  limit=$(mg_limit) || limit='?'
  used=$(mg_used) || used='?'
  peak=$(mg_peak) || peak='?'
  top=$(mg_top | awk '{ printf "%s%s:%d", (NR > 1 ? " " : ""), $2, $1 }')
  echo "mem used=$used max=$limit peak=$peak top: $top"
}

# _mg_wait <need MiB> <timeout s> <stall s, 0 = off>: 0 when there is room (or no reading), 75 otherwise.
_mg_wait() {
  local need=$1 timeout=$2 stall=$3 limit used start low low_at said=no
  limit=$(mg_limit) || return 0
  used=$(mg_used) || return 0
  start=$SECONDS
  low=$used
  low_at=$SECONDS
  while [ $((limit - used)) -lt "$need" ]; do
    [ $((SECONDS - start)) -lt "$timeout" ] || return "$MG_TIMEOUT_EXIT"
    if [ "$stall" -gt 0 ]; then
      if [ "$used" -lt $((low - 32)) ]; then low=$used; low_at=$SECONDS; fi
      [ $((SECONDS - low_at)) -lt "$stall" ] || return "$MG_TIMEOUT_EXIT"
    fi
    if [ "$said" = no ]; then
      echo "mem-guard: waiting for $need MiB free (now $((limit - used)) of $limit MiB)" >&2
      said=yes
    fi
    sleep "$MG_INTERVAL"
    used=$(mg_used) || return 0
  done
  return 0
}

# The log folder (created), or nothing when none can be made.
_mg_dir() {
  local d
  if [ -n "${MEM_GUARD_DIR:-}" ]; then
    d=$MEM_GUARD_DIR
  elif d=$(git rev-parse --git-common-dir 2>/dev/null) && [ -n "$d" ]; then
    case $d in /*) ;; *) d=$PWD/$d ;; esac
    d=$d/dev-build/mem
  else
    d=${HOME:-.}/.cache/agent-desk/mem
  fi
  mkdir -p "$d" 2>/dev/null && printf '%s\n' "$d"
}

# _mg_log <event> <used> <limit>: one tab-separated row in the append-only log (kept to about 4 MiB plus one old file).
_mg_log() {
  [ -n "$MG_LOG" ] || return 0
  printf '%s\t%s\t%s\tused=%s\tlimit=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$MG_LABEL" "$1" "$2" "$3" >>"$MG_LOG" 2>/dev/null || true
}

# The process group of a pid (empty when it is gone).
_mg_pgid() {
  local stat rest
  if [ -r "/proc/$1/stat" ]; then
    stat=$(cat "/proc/$1/stat" 2>/dev/null) || return 0
    rest=${stat##*) }
    # shellcheck disable=SC2086 # split the fields on purpose: state ppid pgrp …
    set -- $rest
    echo "${3:-}"
  else
    ps -o pgid= -p "$1" 2>/dev/null | tr -d ' '
  fi
}

# Signals the job: its whole group when it leads one (setsid made it so; a child can never lead the guard's own group),
# else only the job itself.
_mg_signal() {
  if [ "$(_mg_pgid "$MG_JOB")" = "$MG_JOB" ]; then
    kill "-$1" -- "-$MG_JOB" 2>/dev/null || kill "-$1" "$MG_JOB" 2>/dev/null
  else
    kill "-$1" "$MG_JOB" 2>/dev/null
  fi
}

_mg_stop_job() {
  local until
  [ -n "${MG_JOB:-}" ] || return 0
  _mg_signal TERM
  until=$((SECONDS + MG_GRACE))
  while { kill -0 -- "-$MG_JOB" 2>/dev/null || kill -0 "$MG_JOB" 2>/dev/null; } && [ "$SECONDS" -lt "$until" ]; do
    sleep 0.2
  done
  kill -KILL -- "-$MG_JOB" 2>/dev/null || kill -KILL "$MG_JOB" 2>/dev/null || true
}

# _mg_attempt <headroom> <stop pct> <command…>: one guarded try. Returns the command's code, or 76.
_mg_attempt() {
  local headroom=$1 pct=$2 limit used free tick per n=0 rc
  shift 2
  if [ "$MG_ENV" != none ] && [ -f "$MG_ENV" ]; then
    # shellcheck source=scripts/runner-env.sh
    . "$MG_ENV"
  fi
  limit=$(mg_limit) || limit=0
  if ! _mg_wait "$headroom" "${MEM_GUARD_WAIT_TIMEOUT:-300}" "${MEM_GUARD_STALL:-20}"; then
    used=$(mg_used) || used=0
    free=$((limit - used))
    echo "mem-guard: $MG_LABEL starts with $free MiB free (wanted $headroom); it is stopped if the pod reaches $pct%" >&2
  fi
  export MEM_GUARD_ACTIVE=1
  if command -v setsid >/dev/null 2>&1; then
    setsid "$@" <&0 &
  else
    set -m # macOS has no setsid: a background job of a shell with job control leads its own group
    "$@" <&0 &
  fi
  MG_JOB=$!
  set +m
  used=$(mg_used) || used=0
  _mg_log "start${MEM_GUARD_LOW:+:low}" "$used" "$limit"
  # Sample every MG_INTERVAL seconds, but notice the end of the job within a quarter second.
  read -r per tick <<EOF
$(awk -v i="$MG_INTERVAL" 'BEGIN { t = 0.25; if (i < t) t = i; n = int(i / t + 0.5); if (n < 1) n = 1; print n, t }')
EOF
  MG_STOPPED=no
  while kill -0 "$MG_JOB" 2>/dev/null; do
    if [ $((n % per)) -eq 0 ] && used=$(mg_used); then
      _mg_log sample "$used" "$limit"
      if [ $((used * 100)) -ge $((limit * pct)) ]; then
        MG_STOPPED=yes
        _mg_log stop "$used" "$limit"
        _mg_stop_job
        break
      fi
    fi
    n=$((n + 1))
    # The caller is gone (its shell was killed): the job must not outlive it.
    if ! kill -0 "$MG_CALLER" 2>/dev/null; then
      _mg_stop_job
      exit 143
    fi
    sleep "$tick" &
    wait $! 2>/dev/null
  done
  wait "$MG_JOB" 2>/dev/null
  rc=$?
  MG_JOB=''
  if [ "$MG_STOPPED" = yes ]; then
    echo "mem-guard: stopped $MG_LABEL at $((used * 100 / limit))% (retryable)" >&2
    echo "mem-guard: used $used of $limit MiB, stop at $pct%; not a failure of the command${MG_LOG:+; samples in $MG_LOG}" >&2
    return "$MG_STOP_EXIT"
  fi
  used=$(mg_used) || used=0
  _mg_log "end:$rc" "$used" "$limit"
  return "$rc"
}

mg_run() {
  local label='' headroom=512 pct=92 retry=no rc
  while [ $# -gt 0 ]; do
    case $1 in
      --label) [ $# -ge 2 ] || die 'usage: --label needs a value'; label=$2; shift 2 ;;
      --label=*) label=${1#*=}; shift ;;
      --headroom) [ $# -ge 2 ] || die 'usage: --headroom needs a value'; headroom=$2; shift 2 ;;
      --headroom=*) headroom=${1#*=}; shift ;;
      --stop-pct) [ $# -ge 2 ] || die 'usage: --stop-pct needs a value'; pct=$2; shift 2 ;;
      --stop-pct=*) pct=${1#*=}; shift ;;
      --retry-low) retry=yes; shift ;;
      --) shift; break ;;
      *) die "usage: run [--label X] [--headroom MB] [--stop-pct N] [--retry-low] -- <command> [args…] (got $1)" ;;
    esac
  done
  [ $# -gt 0 ] || die 'usage: run [--label X] [--headroom MB] [--stop-pct N] [--retry-low] -- <command> [args…]'
  case $headroom in '' | *[!0-9]*) die '--headroom takes MiB (a whole number)' ;; esac
  case $pct in '' | *[!0-9]*) die '--stop-pct takes a whole number from 1 to 100' ;; esac
  [ "$pct" -ge 1 ] && [ "$pct" -le 100 ] || die '--stop-pct takes a whole number from 1 to 100'
  [ -n "$label" ] || label=${1##*/}
  MG_LABEL=$(printf '%s' "$label" | tr -c 'A-Za-z0-9._:-' '_' | cut -c1-40)

  # Inside a guarded command the outer guard already watches the pod; with no reading there is nothing to watch.
  if [ -n "${MEM_GUARD_ACTIVE:-}" ]; then exec "$@"; fi
  if [ "$(mg_limit 2>/dev/null || echo 0)" -le 0 ] || ! mg_used >/dev/null; then
    echo "mem-guard: no memory reading here; running $MG_LABEL unguarded" >&2
    exec "$@"
  fi

  MG_ENV=${MEM_GUARD_ENV:-$MG_HERE/../../../scripts/runner-env.sh}
  MG_CALLER=$PPID
  MG_JOB=''
  MG_LOG=''
  local dir
  if dir=$(_mg_dir); then
    MG_LOG=$dir/mem.log
    if [ -n "$(find "$MG_LOG" -size +4096k 2>/dev/null)" ]; then mv -f "$MG_LOG" "$MG_LOG.1" 2>/dev/null || true; fi
  fi
  trap '_mg_stop_job; exit 143' TERM HUP
  trap '_mg_stop_job; exit 130' INT

  _mg_attempt "$headroom" "$pct" "$@"
  rc=$?
  if [ "$rc" -eq "$MG_STOP_EXIT" ] && [ "$retry" = yes ] && [ "${MEM_GUARD_LOW:-}" != 1 ]; then
    echo "mem-guard: retrying $MG_LABEL once with MEM_GUARD_LOW=1 (one worker, smaller heap)" >&2
    export MEM_GUARD_LOW=1
    _mg_attempt "$headroom" "$pct" "$@"
    rc=$?
  fi
  exit "$rc"
}

case ${1:-} in
  limit) mg_limit || { echo 'mem-guard: no memory limit found' >&2; exit 1; } ;;
  used) mg_used || { echo 'mem-guard: no memory reading found' >&2; exit 1; } ;;
  status) mg_status ;;
  tick) mg_tick ;;
  wait-headroom)
    shift
    need=${1:-}
    shift || true
    timeout=300
    stall=60
    while [ $# -gt 0 ]; do
      case $1 in
        --timeout) [ $# -ge 2 ] || die 'usage: --timeout needs seconds'; timeout=$2; shift 2 ;;
        --timeout=*) timeout=${1#*=}; shift ;;
        --stall) [ $# -ge 2 ] || die 'usage: --stall needs seconds'; stall=$2; shift 2 ;;
        --stall=*) stall=${1#*=}; shift ;;
        *) die "usage: wait-headroom <MB> [--timeout S] [--stall S] (got $1)" ;;
      esac
    done
    case $need in '' | *[!0-9]*) die 'usage: wait-headroom <MB> [--timeout S] [--stall S]' ;; esac
    case $timeout in '' | *[!0-9]*) die '--timeout takes whole seconds' ;; esac
    case $stall in '' | *[!0-9]*) die '--stall takes whole seconds' ;; esac
    started=$SECONDS
    if ! _mg_wait "$need" "$timeout" "$stall"; then
      echo "mem-guard: no $need MiB free after $((SECONDS - started))s" >&2
      exit "$MG_TIMEOUT_EXIT"
    fi
    ;;
  run) shift; mg_run "$@" ;;
  *) die 'usage: mem-guard.sh limit | used | status | tick | wait-headroom <MB> [--timeout S] [--stall S] | run [opts] -- <command…>' ;;
esac
