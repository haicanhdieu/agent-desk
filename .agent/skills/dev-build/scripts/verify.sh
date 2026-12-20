#!/usr/bin/env bash
# One-shot verification for a branch: fix once, then lint / typecheck / tests per touched
# package. Lint and typecheck cover every package the branch touches. The tests are the cases select-tests.mjs picks for
# the change, run with their files and a -t pattern (never a whole file or package, never `vitest --changed`), so a run
# costs seconds. Remote CI runs everything and is the backstop.
#
#   verify.sh <worktree> <base> [--since <sha>] [--red <file>] [--e2e-ids <file>...]
#
# <base> is origin/main. --since <sha> scopes the tests to the fix (the head of the last gate result); a sha that is
# not an ancestor of HEAD falls back to the branch scope. --red lists cases ("<file>::<title>") that were red or had no
# result: they always run. Nothing selected for a class starts no test process. Never a full suite: the runner's resources are capped.
# Prints SCOPE, the picker's list, one COMMAND / EXIT / OUTPUT block per command, a TIMING line per job and a final
# VERIFY line (and, per red test job, FAILED_CASE: <file>::<title> or FAILED_UNNAMED: <job>); exit 0 only if all pass. On exit it appends one row to <git dir>/dev-build/gates.tsv (a killed run
# writes none: that is the signal "no result").
#
# Memory: `fix` and every job run under the repo's memory guard (shared-scripts/mem-guard.sh run --label <job> --retry-low),
# so a job that would push the pod past its fixed limit is stopped (exit 76) instead of OOM-killing the whole pod. A
# stopped job prints a `MEMGUARD: <job> stopped (exit 76, retryable)` line and fails the run like any red job: the
# caller waits for headroom and runs verify.sh once more. MEM_GUARD overrides the guard's path; without the guard the
# commands run as before.
set -u
wt=${1:?worktree}; base=${2:?base}; shift 2
since=''; red=''; e2eids=()
abs() { printf '%s/%s' "$(cd "$(dirname "$1")" && pwd)" "$(basename "$1")"; }
while [ $# -gt 0 ]; do
  case $1 in
    --since) since=${2:?--since needs a sha}; shift 2 ;;
    --red) red=$(abs "${2:?--red needs a file}"); shift 2 ;;
    --e2e-ids) shift; while [ $# -gt 0 ] && [ "${1#--}" = "$1" ]; do e2eids+=("$(abs "$1")"); shift; done ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
lib=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd) # before cd: the script may be called by a relative path
guard=${MEM_GUARD-$(cd "$lib" && pwd -P)/../../shared-scripts/mem-guard.sh}
guarded() { # guarded <label> <command…>: the command under the memory guard, or as is when there is none
  local label=$1; shift
  if [ -n "$guard" ] && [ -f "$guard" ]; then bash "$guard" run --label "$label" --retry-low -- "$@"; else "$@"; fi
}
cd "$wt" || exit 2

# One verify at a time per machine. Each lint, typecheck or test command is a memory-heavy node process, so the verifies
# of several runs on one machine must take turns. The lock is lock.sh, shared with pod-lock.sh.
. "$lib/../../shared-scripts/lock.sh"
lock_acquire
out=$(mktemp -d)
head=$(git rev-parse HEAD); mbase=$(git merge-base "$base" HEAD 2>/dev/null || echo "$base"); scope=branch
sel_unit=0; sel_int=0
finish() { # the gate record: one row per run; a killed run (TERM, INT) leaves none
  local rc=$? dev t="" f
  if [ "$rc" -ne 143 ] && [ "$rc" -ne 130 ]; then
    for f in "$out"/*.sec; do [ -f "$f" ] && t="$t${t:+,}$(basename "$f" .sec)=$(cat "$f")"; done
    dev=$(git rev-parse --git-path dev-build 2>/dev/null) && mkdir -p "$dev" 2>/dev/null &&
      printf '%s\tverify\t%s\t%s\t%s\tunit=%s,int=%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$head" "$mbase" "$scope" \
        "$sel_unit" "$sel_int" "$t" "$rc" >>"$dev/gates.tsv"
  fi
  rm -rf "$out"; lock_release
}
trap finish EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
fail=0

echo "HEAD: $head"
files=$(git diff --name-only "$base"...HEAD)
pkgs=$(printf '%s\n' "$files" | sed -nE 's#^(apps|packages)/([^/]+)/.*#\1/\2#p' | sort -u)
echo "PACKAGES: $(printf '%s\n' "$pkgs" | sed 's#.*/#@agentdesk/#' | tr '\n' ' ')"

# 1. fix: serial, because it may rewrite files. Must print "fix: clean." (or "fix: no changed files.") and leave the tree clean.
# Runner pod (no devbox, no Docker; docs/runbooks/runner-pod.md): use the rootless tools instead.
runner_pod=no
[ -f scripts/detect-env.sh ] && bash scripts/detect-env.sh 2>/dev/null | grep -qx 'mode=runner-pod' && runner_pod=yes
if [ "$runner_pod" = yes ]; then
  . scripts/runner-env.sh; fixcmd="node scripts/fix-changed.mjs"
else
  fixcmd="devbox run fix"
fi
guarded verify-fix $fixcmd >"$out/fix.log" 2>&1; fixrc=$?
[ "$fixrc" -ne 76 ] || echo "MEMGUARD: fix stopped (exit 76, retryable)"
grep -Eq '^fix: (clean|no changed files)\.' "$out/fix.log" || fixrc=1
echo "COMMAND: $fixcmd"; echo "EXIT: $fixrc"; echo "OUTPUT (last 20 lines):"; tail -20 "$out/fix.log"
[ "$fixrc" -eq 0 ] || fail=1
dirty=$(git status --porcelain)
if [ -n "$dirty" ]; then echo "FAIL: fix changed files the builder did not commit:"; echo "$dirty"; fail=1; fi

# 2. The tests: the picker decides. It reads git and files only and starts no test. A bad --since falls back to the branch.
scope_note=''
if [ -n "$since" ]; then
  if git cat-file -e "$since^{commit}" 2>/dev/null && git merge-base --is-ancestor "$since" HEAD 2>/dev/null; then
    scope=$since
  else
    since=''; scope_note=' (given sha is not an ancestor)'
  fi
fi
echo "SCOPE: since=$scope$scope_note"
pick=(node "$lib/../../shared-scripts/select-tests.mjs" . "$base")
[ -n "$since" ] && pick+=(--since "$since")
[ -n "$red" ] && pick+=(--red "$red")
[ ${#e2eids[@]} -gt 0 ] && pick+=(--e2e-ids "${e2eids[@]}")
"${pick[@]}" --format log
jobs=$("${pick[@]}" --format jobs) || { echo "FAIL: the test picker failed"; fail=1; jobs=''; }

want_int=no
while IFS='|' read -r cls dir job; do
  [ -n "$job" ] || continue
  case $cls in unit) sel_unit=$((sel_unit + 1)) ;; int) want_int=yes; sel_int=$((sel_int + 1)) ;; esac
done <<JOBS
$jobs
JOBS
export TESTCONTAINERS_RYUK_DISABLED=${TESTCONTAINERS_RYUK_DISABLED:-true}
if [ "$want_int" = yes ] && [ "$runner_pod" = no ] && ! docker ps >/dev/null 2>&1; then
  echo "FAIL: integration tests needed but no container engine is running (unavailable, not passed)"
  fail=1; want_int=no
fi

. "$lib/../../shared-scripts/jobs.sh" # job_files, job_pattern, test_groups

# 3. Build the job lists. Light jobs (lint, typecheck) run CHECK_CONCURRENCY at a time (1 in a run pod, else 2; VERIFY_MAX_PARALLEL overrides), not all at once: each is a
#    memory-heavy node process. Test jobs then run one at a time: several jsdom/vitest suites
#    at once starve each other of CPU and time out.
pkgname() { # package name of a directory; @agentdesk/<dir> when it has none
  local n; n=$(node -e 'try{process.stdout.write(require(process.argv[1]).name||"")}catch{}' "$PWD/$1/package.json" 2>/dev/null)
  echo "${n:-@agentdesk/${1#*/}}"
}
light=(); tests=()
for dir in $pkgs; do
  name=@agentdesk/${dir#*/}; id=${dir//\//_}
  light+=("$id.lint|pnpm --filter $name lint" "$id.typecheck|pnpm --filter $name typecheck")
done
if printf '%s\n' "$files" | grep -q '^scripts/'; then
  light+=("scripts.typecheck|pnpm typecheck")
fi
if printf '%s\n' "$files" | grep -q '^\.agent/skills/'; then
  light+=("skills.typecheck|pnpm exec tsc -p .agent/skills")
fi
while IFS='|' read -r cls dir id; do
  [ -n "$dir" ] || continue
  [ "$cls" = unit ] || [ "$want_int" = yes ] || continue
  if [ "$dir" = scripts ] || [ "$dir" = .agent/skills ]; then
    tests+=("$id|pnpm exec vitest run --root $dir $(job_files "$cls" "$dir")")
  else
    tests+=("$id|pnpm --filter $(pkgname "$dir") exec vitest run $(job_files "$cls" "$dir") --passWithNoTests")
  fi
  job_pattern "$cls" "$dir" >"$out/$id.t"
done <<JOBS
$(test_groups unit int)
JOBS

exec_job() { # exec_job "<id>|<command>"  (command is split on spaces; the -t pattern comes from $out/<id>.t)
  local id=${1%%|*} cmd=${1#*|} t0=$SECONDS t=()
  [ ! -f "$out/$id.t" ] || t=(-t "$(cat "$out/$id.t")")
  set -f; guarded "$id" $cmd ${t[@]+"${t[@]}"} >"$out/$id.log" 2>&1; echo $? >"$out/$id.rc"; set +f
  echo $((SECONDS - t0)) >"$out/$id.sec"
}
max_parallel=${VERIFY_MAX_PARALLEL:-${CHECK_CONCURRENCY:-2}}; started=0
for j in ${light[@]+"${light[@]}"}; do
  exec_job "$j" &
  started=$((started + 1))
  if [ $((started % max_parallel)) -eq 0 ]; then wait; fi
done
wait
for j in ${tests[@]+"${tests[@]}"}; do exec_job "$j"; done

for j in ${light[@]+"${light[@]}"} ${tests[@]+"${tests[@]}"}; do
  id=${j%%|*}; cmd=${j#*|}; rc=$(cat "$out/$id.rc" 2>/dev/null || echo 1)
  [ ! -f "$out/$id.t" ] || cmd="$cmd -t \"$(cat "$out/$id.t")\""
  echo "COMMAND: $cmd"; echo "EXIT: $rc"; echo "OUTPUT (last 20 lines):"; tail -20 "$out/$id.log"
  [ "$rc" -ne 76 ] || echo "MEMGUARD: $id stopped (exit 76, retryable)"
  [ "$rc" -eq 0 ] || fail=1
done
# Red test jobs by name, from the whole job log: the next run's --red file is built from these, not from anyone's memory.
for j in ${tests[@]+"${tests[@]}"}; do
  id=${j%%|*}; [ "$(cat "$out/$id.rc" 2>/dev/null || echo 1)" -ne 0 ] || continue
  dir=$(printf '%s\n' "$j" | sed -nE 's#.*--root ([^ ]+) .*#\1#p')
  if [ -z "$dir" ]; then
    name=$(printf '%s\n' "$j" | sed -nE 's#.*--filter ([^ ]+) .*#\1#p')
    for d in $pkgs; do [ "$(pkgname "$d")" != "$name" ] || dir=$d; done
  fi
  named=$(sed "s/$(printf '\033')\[[0-9;]*m//g" "$out/$id.log" | sed -nE 's#^ *FAIL +([^ ]+\.tsx?) > (.*)$#\1::\2#p' | sort -u)
  if [ -n "$dir" ] && [ -n "$named" ]; then
    printf '%s\n' "$named" | sed "s#^#FAILED_CASE: $dir/#"
  else
    echo "FAILED_UNNAMED: $id"
  fi
done
for j in ${light[@]+"${light[@]}"} ${tests[@]+"${tests[@]}"}; do
  id=${j%%|*}; echo "TIMING: $id $(cat "$out/$id.sec" 2>/dev/null || echo 0)"
done
echo "TREE CLEAN AFTER: $([ -z "$(git status --porcelain)" ] && echo yes || echo "no ($(git status --porcelain | tr '\n' ';'))")"
echo "VERIFY: $([ $fail -eq 0 ] && echo PASS || echo FAIL)"
exit $fail
