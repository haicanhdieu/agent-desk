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

# Memory caps. A run pod has a fixed memory limit that the project sets (never raised from here), and the tools below
# size their pools from the host's CPU count and memory, not the pod's, so an uncapped `pnpm test` or `pnpm typecheck`
# can get the pod OOM-killed (exit 137, the run then shows as paused). The caps follow the pod's cgroup (v2:
# memory.max, cpu.max); with no limit, or no cgroup file, they are the fixed values below. A value the caller already
# set wins. MEM_GUARD_CGROUP_DIR is the test seam scripts/mem-guard.sh also reads.
_rt_cg="${MEM_GUARD_CGROUP_DIR:-/sys/fs/cgroup}"
_rt_mem=''
_rt_cpus=''
_rt_a=''
_rt_b=''
if [ -r "$_rt_cg/memory.max" ]; then
  read -r _rt_a _rt_b <"$_rt_cg/memory.max" || true
  case $_rt_a in '' | *[!0-9]*) ;; *) _rt_mem=$((_rt_a / 1048576)) ;; esac
fi
if [ -r "$_rt_cg/cpu.max" ]; then
  # "<quota> <period>" in microseconds, or "max <period>": whole CPUs, rounded up.
  read -r _rt_a _rt_b <"$_rt_cg/cpu.max" || true
  case "$_rt_a:$_rt_b" in *[!0-9:]* | :* | *: | *:0) ;; *) _rt_cpus=$(((_rt_a + _rt_b - 1) / _rt_b)) ;; esac
  [ "${_rt_cpus:-1}" -ge 1 ] || _rt_cpus=1
fi
# - Node heap: its default follows the machine's memory, so a process grows lazily toward gigabytes before it collects.
#   Pod limit minus 1800 MiB (the agent, Serena and the rest that is always there), at least 1024 and at most 2560:
#   the web `tsc` needs about 2 GiB of heap, and 1024 aborts it with exit 134 (V8 out of memory). It is a ceiling, not
#   a reservation. With no limit: 2560.
_rt_heap=2560
if [ -n "$_rt_mem" ]; then
  _rt_heap=$((_rt_mem - 1800))
  [ "$_rt_heap" -ge 1024 ] || _rt_heap=1024
  [ "$_rt_heap" -le 2560 ] || _rt_heap=2560
fi
# - Workers: one under 6144 MiB (two builders died at 4 GiB), else two, and never more than the pod's CPUs.
_rt_workers=2
if [ -n "$_rt_mem" ] && [ "$_rt_mem" -lt 6144 ]; then _rt_workers=1; fi
if [ -n "$_rt_cpus" ] && [ "$_rt_cpus" -lt "$_rt_workers" ]; then _rt_workers=$_rt_cpus; fi
# Caps this file derived for another limit (the pod was resized, and runner-agent-env.mjs had written the old ones into
# every shell) are dropped and derived again. AGENTDESK_CAPS is "<limit MiB or none>:<heap>".
_rt_caps="${_rt_mem:-none}:$_rt_heap"
if [ -n "${AGENTDESK_CAPS:-}" ] && [ "$AGENTDESK_CAPS" != "$_rt_caps" ]; then
  unset VITEST_MAX_WORKERS E2E_WORKERS CHECK_CONCURRENCY
  _rt_a="--max-old-space-size=${AGENTDESK_CAPS#*:}"
  NODE_OPTIONS="${NODE_OPTIONS:-}"
  NODE_OPTIONS="${NODE_OPTIONS/$_rt_a/}"
  NODE_OPTIONS="${NODE_OPTIONS# }"
  export NODE_OPTIONS="${NODE_OPTIONS% }"
fi
export AGENTDESK_CAPS="$_rt_caps"
# - Vitest: forked workers (jsdom suites are 300-600 MB each). Read natively by vitest.
export VITEST_MAX_WORKERS="${VITEST_MAX_WORKERS:-$_rt_workers}"
# - Playwright: one Chromium per worker (apps/web/playwright.config.ts reads this).
export E2E_WORKERS="${E2E_WORKERS:-1}"
# - Turbo: tasks at once for the root `pnpm typecheck`, `test`, `lint` and `test:unit` (package.json reads this, default 2).
#   Each typecheck task is a tsc process of 700 MB to 2 GiB, so two at once plus the agent fill a pod.
export CHECK_CONCURRENCY="${CHECK_CONCURRENCY:-1}"
case "${NODE_OPTIONS:-}" in
  *--max-old-space-size=*) ;;
  *) export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=$_rt_heap" ;;
esac
unset _rt_cg _rt_mem _rt_cpus _rt_a _rt_b _rt_heap _rt_workers _rt_caps
