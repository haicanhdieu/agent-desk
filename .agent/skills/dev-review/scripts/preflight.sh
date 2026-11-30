#!/usr/bin/env bash
# Resolve a PR (or an issue's open PR) to the few facts the orchestrator needs,
# and apply the rules that stop a run before it touches anything.
#
#   bash preflight.sh <pr-or-issue-number>
#
# It exists so the orchestrator never reads PR or issue text (untrusted): only
# numbers, states and branch names are printed. Read only. Run from the main
# checkout.
#
# Prints:
#   VERDICT=GO|STOP
#   REASON=<one line>                 (STOP only; nothing else follows it reliably)
#   REPO=<owner/name>
#   PR=<number>
#   HEAD_BRANCH=<name>
#   BASE_BRANCH=<name>                the branch the PR merges into
#   ISSUE=<number>|none
#   BOARD=<status>|none
#
# Exit 0 = GO, 10 = STOP, anything else = a command failed.
set -euo pipefail

usage() { sed -n '2,23p' "$0" >&2; exit 2; }
[ $# -eq 1 ] || usage
n=${1#\#}
[[ $n =~ ^[0-9]+$ ]] || { echo "expected a PR or issue number: $1" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
board=$here/../../dev-build/scripts/board.sh
stop() { echo "VERDICT=STOP"; echo "REASON=$*"; exit 10; }

# A closing line in a PR body: "Closes #12", "Fixes #12", "Resolves #12", "Refs #12".
closing='(?i)\\b(close[sd]?|fix(es|ed)?|resolve[sd]?|refs):?\\s+#'

repo=$(gh repo view --json nameWithOwner -q .nameWithOwner)

# Issues and PRs share one number space, so a number is exactly one of the two.
# Ask for `state`: with only `number`, gh answers without checking that a PR exists.
if ! gh pr view "$n" --json state >/dev/null 2>&1; then
  gh issue view "$n" --json number >/dev/null
  prs=$(gh pr list --state open --limit 200 --json number,body \
    --jq "[.[] | select((.body // \"\") | test(\"${closing}${n}\\\\b\")) | .number] | join(\" \")")
  [[ $prs =~ ^[0-9]+$ ]] || stop "issue #$n needs exactly one open PR, found: ${prs:-none}"
  n=$prs
fi

# gh's own --jq: a runner pod has no jq binary. One value per line; the last one may be empty.
# GitHub fills closingIssuesReferences only for PRs into the default branch, so the issue falls back to the body.
fields=$(gh pr view "$n" --json state,isCrossRepository,headRefName,baseRefName,closingIssuesReferences,body --jq "
  [.state, (.isCrossRepository | tostring), .headRefName, .baseRefName,
   ((.closingIssuesReferences[0].number // ([(.body // \"\") | scan(\"${closing}([0-9]+)\") | .[-1]] | .[0]) // \"\") | tostring)
  ] | .[]")
{ read -r state; read -r cross; read -r head; read -r base; read -r issue || issue=""; } <<<"$fields"
[ "$state" = OPEN ] || stop "PR #$n is $state"
[ "$cross" = false ] || stop "PR #$n is from a fork; this workflow cannot push to it"

status=none
if [ -n "$issue" ]; then
  # A board that cannot be read never stops a review (SKILL.md "No board").
  if ! status=$(bash "$board" get "$issue"); then
    echo "board unavailable: skip every board step in this run" >&2
    status=none
  fi
  [ "$status" != Blocked ] ||
    stop "issue #$issue is Blocked: answer the question, move it back to In review, then run again"
fi

# Never ask the same question twice: a stop comment needs a later reply from a person.
unanswered=$(gh pr view "$n" --json comments --jq '
  .comments as $c
  | ([range(0; $c|length) | select($c[.].body | startswith("**dev-review: I stopped"))] | last) as $i
  | if $i == null then "no"
    elif ($c[($i+1):] | any((.body | startswith("**dev-review")) | not)) then "no"
    else "yes" end')
[ "$unanswered" = no ] || stop "the last 'dev-review: I stopped' comment on PR #$n has no answer yet"

echo "VERDICT=GO"
echo "REPO=$repo"
echo "PR=$n"
echo "HEAD_BRANCH=$head"
echo "BASE_BRANCH=$base"
echo "ISSUE=${issue:-none}"
echo "BOARD=${status:-none}"
