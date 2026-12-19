# shellcheck shell=bash
# Source me (`. scripts/runner-env.sh`) after scripts/runner-setup.sh. Exports what the tests need to use the
# rootless tools in $HOME instead of Docker and runtime downloads. Only exports what is installed, so it is safe to
# source after a minimal setup or on a machine without the tools (then it changes nothing but PATH).

_rt_tools="${RUNNER_TOOLS_DIR:-$HOME/.local/opt/runner-tools}"
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$PATH" ;; esac

if [ -x "$_rt_tools/postgresql/bin/postgres" ]; then
  # startPg() (packages/db/src/testing.ts) runs one throwaway server per call from these binaries.
  export TEST_PG_MODE=local
  export TEST_PG_BIN_DIR="$_rt_tools/postgresql/bin"
fi
if [ -x "$_rt_tools/temporal-cli/temporal" ]; then
  export TEMPORAL_CLI_PATH="$_rt_tools/temporal-cli/temporal"
fi
if [ -x "$_rt_tools/temporal-test-server/temporal-test-server" ]; then
  export TEMPORAL_TEST_SERVER_PATH="$_rt_tools/temporal-test-server/temporal-test-server"
fi
if [ -d "$_rt_tools/syslibs" ]; then
  # Chromium's shared libraries, unpacked from Debian packages (no root). Only libraries the image lacks.
  _rt_multiarch="$(uname -m)-linux-gnu"
  _rt_libs="$_rt_tools/syslibs/usr/lib/$_rt_multiarch:$_rt_tools/syslibs/lib/$_rt_multiarch"
  case ":${LD_LIBRARY_PATH:-}:" in
    *":$_rt_libs:"*) ;;
    *) export LD_LIBRARY_PATH="$_rt_libs${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" ;;
  esac
  if [ -f "$_rt_tools/syslibs/fonts.conf" ]; then export FONTCONFIG_FILE="$_rt_tools/syslibs/fonts.conf"; fi
  export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"
  unset _rt_multiarch _rt_libs
fi
unset _rt_tools

# Memory caps. A run pod has a fixed memory limit (never raised from here, often 4 GiB) and no swap, and the tools below
# size their pools from the host's CPU count and memory (nproc says 8 where the pod may use 2 CPUs), so an uncapped
# `pnpm test` or `pnpm typecheck` can get the whole pod OOM-killed (exit 137). The caps follow the pod's cgroup
# (memory.max and cpu.max, v1 as a fallback; MEM_GUARD_LIMIT_MB overrides the limit); with no limit they are the fixed
# values below. A value the caller already set wins, except under MEM_GUARD_LOW=1 (the second try of
# `.agent/skills/shared-scripts/mem-guard.sh run --retry-low`), which forces one worker everywhere and a smaller heap.
# MEM_GUARD_CGROUP_DIR is the test seam .agent/skills/shared-scripts/mem-guard.sh also reads. The runner image exports the same
# NODE_OPTIONS, VITEST_MAX_WORKERS and UV_THREADPOOL_SIZE for every shell (images/runner/entrypoint.sh); keep the two in step.
_rt_cg="${MEM_GUARD_CGROUP_DIR:-/sys/fs/cgroup}"
_rt_mem="${MEM_GUARD_LIMIT_MB:-}"
_rt_cpus=''
_rt_a=''
_rt_b=''
case $_rt_mem in *[!0-9]*) _rt_mem='' ;; esac
if [ -z "$_rt_mem" ]; then
  if [ -r "$_rt_cg/memory.max" ]; then
    read -r _rt_a _rt_b <"$_rt_cg/memory.max" || true
  elif [ -r "$_rt_cg/memory/memory.limit_in_bytes" ]; then
    read -r _rt_a _rt_b <"$_rt_cg/memory/memory.limit_in_bytes" || true
    case $_rt_a in ????????????????*) _rt_a='' ;; esac # v1 "no limit" is a 19-digit number
  fi
  case $_rt_a in '' | *[!0-9]*) ;; *) _rt_mem=$((_rt_a / 1048576)) ;; esac
fi
_rt_a=''
_rt_b=''
if [ -r "$_rt_cg/cpu.max" ]; then
  read -r _rt_a _rt_b <"$_rt_cg/cpu.max" || true # "<quota> <period>" in microseconds, or "max <period>"
elif [ -r "$_rt_cg/cpu/cpu.cfs_quota_us" ] && [ -r "$_rt_cg/cpu/cpu.cfs_period_us" ]; then
  read -r _rt_a <"$_rt_cg/cpu/cpu.cfs_quota_us" || true # -1 = no quota
  read -r _rt_b <"$_rt_cg/cpu/cpu.cfs_period_us" || true
fi
case "$_rt_a:$_rt_b" in *[!0-9:]* | :* | *: | *:0 | 0:*) ;; *) _rt_cpus=$(((_rt_a + _rt_b - 1) / _rt_b)) ;; esac
# _rt_cap <n>: n, but never more than the pod's CPUs.
_rt_cap() { if [ -n "$_rt_cpus" ] && [ "$_rt_cpus" -lt "$1" ]; then echo "$_rt_cpus"; else echo "$1"; fi; }
# - Node heap: its default follows the machine's memory, so a process grows lazily toward gigabytes before it collects.
#   Limit minus 1536 MiB (the agent and what always runs beside it), from 1024 to 4096; 2560 at 4 GiB and with no limit.
#   Not lower than 2560 where it fits: the web `tsc` needs about 2 GiB of heap, and 1024 aborts it with exit 134. It is
#   a ceiling, not a reservation: the guard, not the heap, protects a pod that runs short.
_rt_heap=2560
if [ -n "$_rt_mem" ]; then
  _rt_heap=$((_rt_mem - 1536))
  [ "$_rt_heap" -ge 1024 ] || _rt_heap=1024
  [ "$_rt_heap" -le 4096 ] || _rt_heap=4096
fi
# - Vitest workers (forked; jsdom suites are 300-600 MB each): 1 under 6 GiB, 2 under 12 GiB, else 4.
# - Playwright workers (one Chromium each) and turbo tasks (a typecheck task is a tsc of 700 MB to 2 GiB): 1 under 12 GiB.
_rt_vitest=2
_rt_heavy=1
if [ -n "$_rt_mem" ]; then
  if [ "$_rt_mem" -lt 6144 ]; then
    _rt_vitest=1
  elif [ "$_rt_mem" -ge 12288 ]; then
    _rt_vitest=4
    _rt_heavy=2
  fi
fi
_rt_vitest=$(_rt_cap "$_rt_vitest")
_rt_heavy=$(_rt_cap "$_rt_heavy")
_rt_child=''
if [ -n "$_rt_mem" ]; then
  _rt_child=4
  [ "$_rt_mem" -ge 8192 ] || _rt_child=2
  _rt_child=$(_rt_cap "$_rt_child")
elif [ -n "$_rt_cpus" ]; then
  _rt_child=$(_rt_cap 4)
fi
_rt_uv=''
if [ -n "$_rt_cpus" ]; then
  _rt_uv=$(_rt_cap 4)
  [ "$_rt_uv" -ge 2 ] || _rt_uv=2
fi
if [ "${MEM_GUARD_LOW:-}" = 1 ]; then
  # The second try after the guard stopped a command: one of everything, and a heap 512 MiB smaller (at least 1024).
  _rt_heap=$((_rt_heap - 512))
  [ "$_rt_heap" -ge 1024 ] || _rt_heap=1024
  export VITEST_MAX_WORKERS=1 E2E_WORKERS=1 CHECK_CONCURRENCY=1 UV_THREADPOOL_SIZE=2
  export npm_config_workspace_concurrency=1 npm_config_child_concurrency=1
  NODE_OPTIONS=$(printf '%s' "${NODE_OPTIONS:-}" | sed -E 's/(^| )--max-old-space-size=[0-9]+//g; s/^ +//')
  export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=$_rt_heap"
else
  # Read natively by vitest.
  export VITEST_MAX_WORKERS="${VITEST_MAX_WORKERS:-$_rt_vitest}"
  # apps/web/playwright.config.ts reads this.
  export E2E_WORKERS="${E2E_WORKERS:-$_rt_heavy}"
  # Turbo tasks at once for the root `pnpm typecheck`, `test`, `lint` and `test:unit` (package.json reads it, default 2).
  export CHECK_CONCURRENCY="${CHECK_CONCURRENCY:-$_rt_heavy}"
  # pnpm: packages at once for `pnpm -r`, and install scripts at once (pnpm reads npm_config_* settings).
  if [ -n "$_rt_child" ]; then
    export npm_config_workspace_concurrency="${npm_config_workspace_concurrency:-$_rt_heavy}"
    export npm_config_child_concurrency="${npm_config_child_concurrency:-$_rt_child}"
  fi
  # libuv's thread pool (fs, dns, zlib, crypto) is 4 by default whatever the CPU limit.
  if [ -n "$_rt_uv" ]; then export UV_THREADPOOL_SIZE="${UV_THREADPOOL_SIZE:-$_rt_uv}"; fi
  case "${NODE_OPTIONS:-}" in
    *--max-old-space-size=*) ;;
    *) export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=$_rt_heap" ;;
  esac
fi
unset -f _rt_cap
unset _rt_cg _rt_mem _rt_cpus _rt_a _rt_b _rt_heap _rt_vitest _rt_heavy _rt_child _rt_uv
