#!/usr/bin/env bash
# create-pr's local gates for a branch, limited to what the diff against <base> touches: fix once, then lint / typecheck /
# tests / changed-line coverage / build, and with --e2e the changed e2e specs. Tests are scoped to the change
# (vitest --changed <base>), never a full suite (vitest itself reruns a package whole when its package.json or vitest
# config changes). Remote CI runs everything, including the package, baseline and sensitive-path coverage floors.
#
#   pr-gates.sh <worktree> <base> [--e2e]
#
# <base> is origin/main. Leave out --e2e only when the caller already has e2e results for this head.
# Prints one COMMAND / EXIT / OUTPUT block per command and a final VERIFY line; exit 0 only if all pass.
set -u
wt=${1:?worktree}; base=${2:?base}; e2e=${3:-}
[ -z "$e2e" ] || [ "$e2e" = "--e2e" ] || { echo "unknown option: $e2e" >&2; exit 2; }
lib=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd) # before cd: the script may be called by a relative path
cd "$wt" || exit 2

# One verify at a time per machine. Each lint, typecheck or test command is a memory-heavy node process, so the verifies
# of several units (phases/units.md runs up to 3 at once) must take turns. The lock is lock.sh, shared with pod-lock.sh.
. "$lib/../../dev-build/scripts/lock.sh" # the same machine-wide lock as dev-build's verify.sh: heavy runs take turns
lock_acquire
out=$(mktemp -d)
trap 'rm -rf "$out"; lock_release' EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
fail=0

echo "HEAD: $(git rev-parse HEAD)"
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

# 2. Integration tests (Docker, slow): only when the diff touches one or the DB package, and then
#    only those the change reaches. Otherwise CI's integration shards run them.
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
changed_test() { # changed_test "<id>" "<package name>" "<vitest filter and options>"; collects changed-line coverage
  tests+=("$1|pnpm --filter $2 exec vitest run --changed $base --passWithNoTests $3 --coverage.enabled --coverage.reporter=json --coverage.reportsDirectory=$out/cov/$1")
  reports="$reports $out/cov/$1/coverage-final.json"
}
int_jobs() { # integration tests the change reaches, in the gated packages that have any (web has none)
  for dir in $pkgs; do
    case $dir in apps/web | images/*) continue ;; esac
    changed_test "${dir//\//_}.testint" "@agentdesk/${dir#*/}" "int.test"
  done
}
for dir in $pkgs; do
  name=@agentdesk/${dir#*/}; id=${dir//\//_}
  light+=("$id.lint|pnpm --filter $name lint" "$id.typecheck|pnpm --filter $name typecheck")
  case $dir in
    images/*) tests+=("$id.test|pnpm --filter $name exec vitest run --changed $base --passWithNoTests") ;; # not coverage-gated
    apps/web) changed_test "$id.test" "$name" "--testTimeout=15000 --exclude **/*.int.test.ts" ;;
    *) changed_test "$id.test" "$name" "--exclude **/*.int.test.ts" ;;
  esac
done
[ "$want_int" = yes ] && int_jobs

# Shell scripts and image files have no import graph for --changed to follow: run the tests that name the changed file.
names=$(printf '%s\n' "$files" | grep -E '(\.(sh|mjs|py)|(^|/)(Dockerfile|nginx\.conf))$' | sed 's#.*/##' | sort -u)
related() { # related <test dir>: basenames of the test files in it that mention a changed file
  [ -n "$names" ] && [ -d "$1" ] || return 0
  printf '%s\n' "$names" | while read -r n; do grep -rlF -- "$n" "$1" --include='*.test.ts' --exclude-dir=node_modules; done |
    sed 's#.*/##' | sort -u | tr '\n' ' '
}
script_related=$(related scripts)
if printf '%s\n' "$files" | grep -q '^scripts/'; then
  light+=("scripts.typecheck|pnpm exec tsc -p scripts")
  tests+=("scripts.test|pnpm exec vitest run --root scripts --changed $base --passWithNoTests")
fi
[ -n "$script_related" ] && tests+=("scripts.related|pnpm exec vitest run --root scripts $script_related")
runner_related=$(related images/runner/test)
[ -n "$runner_related" ] && tests+=("runner.related|pnpm --filter @agentdesk/runner exec vitest run $runner_related")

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
      if [ "$app" = runner ]; then ctx=images/runner; df=images/runner/Dockerfile; else ctx=.; df=apps/$app/Dockerfile; fi
      builds+=("$app.image|docker build -f $df -t agentdesk-$app:verify $ctx" "$app.smoke|env IMAGE_TAG=verify bash scripts/smoke-app-images.sh $app")
    done
  elif [ "$runner_pod" = yes ]; then
    echo "NOT RUN: image build (runner pod has no container engine), CI builds:$images"
  else
    echo "FAIL: image build needed but no container engine is running (unavailable, not passed):$images"
    fail=1
  fi
fi

exec_job() { # exec_job "<id>|<command>"  (command is split on spaces; no quoting needed)
  local id=${1%%|*} cmd=${1#*|}
  set -f; $cmd >"$out/$id.log" 2>&1; echo $? >"$out/$id.rc"; set +f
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
    echo "COMMAND: $cmd"; echo "EXIT: $rc"; echo "OUTPUT (last 20 lines):"; tail -20 "$out/$id.log"
    [ "$rc" -eq 0 ] || fail=1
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
echo "VERIFY: $([ $fail -eq 0 ] && echo PASS || echo FAIL)"
exit $fail
