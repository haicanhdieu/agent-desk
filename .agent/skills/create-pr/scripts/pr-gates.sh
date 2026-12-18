#!/usr/bin/env bash
# create-pr's local gates for a branch, limited to what the diff against <base> touches: fix once, then lint / typecheck /
# tests / changed-line coverage / build, and with --e2e the changed e2e specs. The tests are the files select-tests.mjs
# picks for the branch (changed tests, the test beside a changed file, tests that import it directly, one import level;
# never `vitest --changed`, never a whole package). A changed package.json or test config is left to CI (LEFT TO CI).
# Remote CI runs everything, including the package, baseline and sensitive-path coverage floors.
#
#   pr-gates.sh <worktree> <base> [--e2e] [--force]
#
# <base> is origin/main. Leave out --e2e only when the caller already has e2e results for this head.
# Once per head: when <git dir>/dev-build/gates.tsv holds a passing pr-gates row for this head, merge-base and options and
# the tree is clean, it prints REUSED, VERIFY: PASS and ends at once. --force runs anyway.
# Prints one COMMAND / EXIT / OUTPUT block per command, a TIMING line per job and a final VERIFY line; exit 0 only if all
# pass. A job the memory guard stopped twice prints a MEMGUARD line; with nothing else red the
# last line is VERIFY: MEMGUARD and the exit is 75 (no result, run it again alone; never a pass, never a test failure). On exit it appends one row to the gate record (a killed run writes none: that is the signal "no result").
set -u
wt=${1:?worktree}; base=${2:?base}; shift 2
e2e=''; force=no
for opt in "$@"; do
  case $opt in
    --e2e) e2e=--e2e ;;
    --force) force=yes ;;
    *) echo "unknown option: $opt" >&2; exit 2 ;;
  esac
done
lib=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd) # before cd: the script may be called by a relative path
cd "$wt" || exit 2

head=$(git rev-parse HEAD); mbase=$(git merge-base "$base" HEAD 2>/dev/null || echo "$base"); opts=${e2e:+e2e}; opts=${opts:--}
record="$(git rev-parse --git-path dev-build)/gates.tsv"
if [ "$force" = no ] && [ -f "$record" ] && [ -z "$(git status --porcelain)" ]; then
  row=$(awk -F'\t' -v h="$head" -v m="$mbase" -v o="$opts" '$2 == "pr-gates" && $3 == h && $4 == m && $9 == o { r = $0 } END { print r }' "$record")
  if [ -n "$row" ] && [ "$(printf '%s' "$row" | cut -f8)" = 0 ]; then
    echo "REUSED: pr-gates PASS @$head ($(printf '%s' "$row" | cut -f1))"
    echo "VERIFY: PASS"
    exit 0
  fi
fi

# One verify at a time per machine. Each lint, typecheck or test command is a memory-heavy node process, so the verifies
# of several runs on one machine must take turns. The lock is lock.sh, shared with pod-lock.sh.
. "$lib/../../dev-build/scripts/lock.sh" # the same machine-wide lock as dev-build's verify.sh: heavy runs take turns
lock_acquire
out=$(mktemp -d)
scope=branch; sel_unit=0; sel_int=0
finish() { # the gate record: one row per run; a killed run (TERM, INT) leaves none
  local rc=$? t="" f
  if [ "$rc" -ne 143 ] && [ "$rc" -ne 130 ]; then
    for f in "$out"/*.sec; do [ -f "$f" ] && t="$t${t:+,}$(basename "$f" .sec)=$(cat "$f")"; done
    mkdir -p "$(dirname "$record")" 2>/dev/null &&
      printf '%s\tpr-gates\t%s\t%s\t%s\tunit=%s,int=%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$head" "$mbase" "$scope" \
        "$sel_unit" "$sel_int" "$t" "$rc" "$opts" >>"$record"
  fi
  rm -rf "$out"; lock_release
}
trap finish EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
fail=0; memguard=0

echo "HEAD: $head"
files=$(git diff --name-only "$base"...HEAD)
present=$(git diff --name-only --diff-filter=d "$base"...HEAD)
pkgs=$(printf '%s\n' "$files" | sed -nE 's#^(apps|packages|images)/([^/]+)/.*#\1/\2#p' | sort -u)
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
$fixcmd >"$out/fix.log" 2>&1; fixrc=$?
grep -Eq '^fix: (clean|no changed files)\.' "$out/fix.log" || fixrc=1
echo "COMMAND: $fixcmd"; echo "EXIT: $fixrc"; echo "OUTPUT (last 20 lines):"; tail -20 "$out/fix.log"
[ "$fixrc" -eq 0 ] || fail=1
dirty=$(git status --porcelain)
if [ -n "$dirty" ]; then echo "FAIL: fix changed files the builder did not commit:"; echo "$dirty"; fail=1; fi

# 2. The tests: the picker decides (branch scope). It reads git and files only. A class with nothing selected starts no process.
echo "SCOPE: since=$scope"
picker=("$lib/../../dev-build/scripts/select-tests.mjs" . "$base")
node "${picker[@]}" --format log
jobs=$(node "${picker[@]}" --format jobs) || { echo "FAIL: the test picker failed"; fail=1; jobs=''; }
while IFS='|' read -r cls dir job; do
  [ -n "$job" ] || continue
  case $cls in unit) sel_unit=$((sel_unit + 1)) ;; int) sel_int=$((sel_int + 1)) ;; esac
done <<JOBS
$jobs
JOBS

# Integration tests (Docker, slow) run at the start only when the diff touches one or the DB package, and then only
# the files the picker selected. Otherwise they run once, in step 4, if changed-line coverage is short.
want_int=no
printf '%s\n' "$files" | grep -qE '\.int\.test\.ts$|^packages/db/' && want_int=yes
export TESTCONTAINERS_RYUK_DISABLED=${TESTCONTAINERS_RYUK_DISABLED:-true}
if [ "$want_int" = yes ] && [ "$runner_pod" = no ] && ! docker ps >/dev/null 2>&1; then
  echo "FAIL: integration tests needed but no container engine is running (unavailable, not passed)"
  fail=1; want_int=no
fi

# 3. Build the job lists. Light jobs (lint, typecheck) run CHECK_CONCURRENCY at a time (1 in a run pod, else 2; VERIFY_MAX_PARALLEL overrides), not all at once: each is a
#    memory-heavy node process. Test jobs then run one at a time: several jsdom/vitest suites
#    at once starve each other of CPU and time out.
light=(); tests=(); reports=''
pkgname() { # package name of a directory; @agentdesk/<dir> when it has none
  local n; n=$(node -e 'try{process.stdout.write(require(process.argv[1]).name||"")}catch{}' "$PWD/$1/package.json" 2>/dev/null)
  echo "${n:-@agentdesk/${1#*/}}"
}
covered_test() { # covered_test <id> <package name> "<files>" "<options>"; collects changed-line coverage
  tests+=("$1|pnpm --filter $2 exec vitest run $3 --passWithNoTests $4 --coverage.enabled --coverage.reporter=json --coverage.reportsDirectory=$out/cov/$1")
  reports="$reports $out/cov/$1/coverage-final.json"
}
. "$lib/../../dev-build/scripts/jobs.sh" # job_files, job_pattern, test_groups
int_jobs() { # the picker's integration files, in the gated packages that have any (web has none)
  while IFS='|' read -r cls dir id; do
    case $dir in '' | apps/web | images/*) continue ;; esac
    covered_test "$id" "$(pkgname "$dir")" "$(job_files "$cls" "$dir")" ""
    job_pattern "$cls" "$dir" >"$out/$id.t"
  done <<JOBS
$(test_groups int)
JOBS
}
for dir in $pkgs; do
  name=@agentdesk/${dir#*/}; id=${dir//\//_}
  light+=("$id.lint|pnpm --filter $name lint" "$id.typecheck|pnpm --filter $name typecheck")
done
if printf '%s\n' "$files" | grep -q '^scripts/'; then
  light+=("scripts.typecheck|pnpm exec tsc -p scripts")
fi
while IFS='|' read -r cls dir id; do
  [ -n "$dir" ] || continue
  rel=$(job_files "$cls" "$dir")
  case $dir in
    scripts) tests+=("$id|pnpm exec vitest run --root scripts $rel") ;;
    images/*) tests+=("$id|pnpm --filter $(pkgname "$dir") exec vitest run $rel --passWithNoTests") ;; # not coverage-gated
    apps/web) covered_test "$id" "$(pkgname "$dir")" "$rel" "--testTimeout=15000" ;;
    *) covered_test "$id" "$(pkgname "$dir")" "$rel" "" ;;
  esac
  job_pattern "$cls" "$dir" >"$out/$id.t"
done <<JOBS
$(test_groups unit)
JOBS
[ "$want_int" = yes ] && int_jobs

# Build: the web bundle when the web app or the contracts it imports change; an image when its build files change.
builds=()
if printf '%s\n' "$present" | grep -E '^(apps/web/(src/|public/|index\.html|vite\.config)|packages/contracts/src/)' | grep -qvE '\.test\.tsx?$'; then
  builds+=("web.build|pnpm --filter @agentdesk/web exec vite build")
fi
images=''
for app in api worker web; do
  printf '%s\n' "$files" | grep -qE "^(\.dockerignore|apps/$app/(Dockerfile|nginx\.conf))$" && images="$images $app"
done
printf '%s\n' "$files" | grep -E '^images/runner/' | grep -qvE '^images/runner/(test/|.*\.md$)' && images="$images runner"
if [ -n "$images" ]; then
  if docker ps >/dev/null 2>&1; then
    for app in $images; do
      if [ "$app" = runner ]; then
        # the runner image builds from the assembled context (images/runner plus each plugin's runner folder); $out is removed on exit
        ctx=$(mktemp -d "$out/runner-ctx.XXXXXX")
        if node scripts/runner-context.mjs "$ctx" >/dev/null; then df="$ctx/Dockerfile"
        else echo "FAIL: could not assemble the runner image context"; fail=1; continue; fi
      else ctx=.; df=apps/$app/Dockerfile; fi
      builds+=("$app.image|docker build -f $df -t agentdesk-$app:verify $ctx" "$app.smoke|env IMAGE_TAG=verify bash scripts/smoke-app-images.sh $app")
    done
  elif [ "$runner_pod" = yes ]; then
    echo "NOT RUN: image build (runner pod has no container engine), CI builds:$images"
  else
    echo "FAIL: image build needed but no container engine is running (unavailable, not passed):$images"
    fail=1
  fi
fi

# The memory guard (scripts/mem-guard.sh): in a pod with a memory limit each job waits for free memory, is watched, and is
# stopped (exit 75) before it fills the pod, then tried once more with one worker. Without a limit it changes nothing.
if [ -f "$lib/../../../../scripts/mem-guard.sh" ]; then
  # shellcheck source=/dev/null
  . "$lib/../../../../scripts/mem-guard.sh"
else
  mem_guard_retry() { shift; "$@"; }
fi
exec_job() { # exec_job "<id>|<command>"  (command is split on spaces; the -t pattern comes from $out/<id>.t)
  local id=${1%%|*} cmd=${1#*|} t0=$SECONDS t=() guard=(mem_guard_retry auto)
  [ ! -f "$out/$id.t" ] || t=(-t "$(cat "$out/$id.t")")
  [ "$id" != e2e ] || guard=() # e2e-changed.sh guards each of its own steps
  set -f; ${guard[@]+"${guard[@]}"} $cmd ${t[@]+"${t[@]}"} >"$out/$id.log" 2>&1; echo $? >"$out/$id.rc"; set +f
  echo $((SECONDS - t0)) >"$out/$id.sec"
}
max_parallel=${VERIFY_MAX_PARALLEL:-${CHECK_CONCURRENCY:-2}}; started=0
for j in ${light[@]+"${light[@]}"}; do
  exec_job "$j" &
  started=$((started + 1))
  if [ $((started % max_parallel)) -eq 0 ]; then wait; fi
done
wait
for j in ${tests[@]+"${tests[@]}"} ${builds[@]+"${builds[@]}"}; do exec_job "$j"; done

report() { # report "<id>|<command>"...
  for j in "$@"; do
    id=${j%%|*}; cmd=${j#*|}; rc=$(cat "$out/$id.rc" 2>/dev/null || echo 1)
    [ ! -f "$out/$id.t" ] || cmd="$cmd -t \"$(cat "$out/$id.t")\""
    echo "COMMAND: $cmd"; echo "EXIT: $rc"; echo "OUTPUT (last 20 lines):"; tail -20 "$out/$id.log"
    echo "TIMING: $id $(cat "$out/$id.sec" 2>/dev/null || echo 0)"
    if [ "$rc" -eq 75 ]; then echo "MEMGUARD: $id was stopped for memory twice: no result (memory), not a failure"; memguard=1
    elif [ "$rc" -ne 0 ]; then fail=1; fi
  done
}
jobs_run=(${light[@]+"${light[@]}"} ${tests[@]+"${tests[@]}"} ${builds[@]+"${builds[@]}"})
[ ${#jobs_run[@]} -eq 0 ] || report "${jobs_run[@]}"

# 4. Changed-line coverage (the CI patch gate). If it is short, integration tests may cover the rest: run them once.
if [ -n "$reports" ] && [ -f coverage-thresholds.json ]; then
  patch_cmd() { echo "patch.coverage|pnpm --silent exec tsx $lib/../../../../scripts/patch-coverage.ts $base coverage-thresholds.json$reports"; }
  exec_job "$(patch_cmd)"
  if [ "$(cat "$out/patch.coverage.rc")" -ne 0 ] && [ "$fail" -eq 0 ] && [ "$want_int" = no ]; then
    if [ "$runner_pod" = yes ] || docker ps >/dev/null 2>&1; then
      tests=(); int_jobs
      if [ ${#tests[@]} -gt 0 ]; then
        for j in "${tests[@]}"; do exec_job "$j"; done
        report "${tests[@]}"
        exec_job "$(patch_cmd)"
      fi
    else
      echo "NOTE: integration tests might cover these lines, but no container engine is running"
    fi
  fi
  report "$(patch_cmd)"
fi

# 5. E2E: only the changed specs.
if [ "$e2e" = "--e2e" ]; then
  exec_job "e2e|bash $lib/e2e-changed.sh . $base $runner_pod"
  report "e2e|e2e-changed.sh (changed specs only)"
fi
echo "TREE CLEAN AFTER: $([ -z "$(git status --porcelain)" ] && echo yes || echo "no ($(git status --porcelain | tr '\n' ';'))")"
# Stopped by the memory guard and nothing else red: no result, not a failure. Exit 75, so nobody reads it as a pass.
if [ $fail -eq 0 ] && [ $memguard -eq 1 ]; then echo "VERIFY: MEMGUARD"; exit 75; fi
echo "VERIFY: $([ $fail -eq 0 ] && echo PASS || echo FAIL)"
exit $fail
