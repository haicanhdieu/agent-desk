#!/usr/bin/env bash
# Runs one picker line (one e2e spec and its -g pattern) under the memory guard and records each test's result, so the
# gate's verdict comes from Playwright's own report and not from anybody's summary.
#
#   gate-e2e.sh <rows.jsonl> <class> <spec> <pattern>     from the checkout; <spec> is repo-relative, as the picker prints it
#
# It first lists the selected cases (each starts with no result), then runs them. Exit: Playwright's (76: the guard
# stopped it, retryable). MEM_GUARD overrides the guard's path; without the guard the command runs as before.
set -u
rows=${1:?rows file}; cls=${2:?class}; spec=${3:?spec}; pattern=${4:?pattern}
lib=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
guard=${MEM_GUARD-$lib/../../shared-scripts/mem-guard.sh}
report=$(mktemp -u "${TMPDIR:-/tmp}/gate-e2e.XXXXXX").json
trap 'rm -f "$report"' EXIT
cmd=(pnpm --filter @agentdesk/web exec playwright test "${spec#apps/web/}" -g "$pattern" --workers=1)

PLAYWRIGHT_JSON_OUTPUT_NAME=$report "${cmd[@]}" --list --reporter=json >/dev/null
node "$lib/gate-verdict.mjs" collect "$rows" "$cls" "$spec" "$report" --list
rm -f "$report"

guarded=()
[ -n "$guard" ] && [ -f "$guard" ] && guarded=(bash "$guard" run --label "${cls/:/-}" --retry-low --)
PLAYWRIGHT_JSON_OUTPUT_NAME=$report ${guarded[@]+"${guarded[@]}"} "${cmd[@]}" --reporter=line,json
rc=$?
node "$lib/gate-verdict.mjs" collect "$rows" "$cls" "$spec" "$report"
exit $rc
