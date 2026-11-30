#!/usr/bin/env bash
# End a merged run's checkout.
#
#   bash cleanup.sh <worktree>
#
# A run worktree is removed. The main checkout (an in-place run on a runner pod) is never removed: it goes back to
# `main` and fast-forwards. Nothing is reset, stashed or forced.
#
# Prints CLEANUP=removed-worktree|checkout-on-main. Exit 2 = bad input; 3 = left as it was (the main checkout is dirty
# or mid-rebase) or it could not fast-forward, so say so in the report.
set -euo pipefail

usage() { sed -n '2,10p' "$0" >&2; exit 2; }
[ $# -eq 1 ] || usage
wt=$1
[ -d "$wt" ] && git -C "$wt" rev-parse --is-inside-work-tree >/dev/null 2>&1 ||
  { echo "not a git worktree: $wt" >&2; exit 2; }

common=$(cd "$wt" && cd "$(git rev-parse --git-common-dir)" && pwd -P)
own=$(cd "$wt" && cd "$(git rev-parse --git-dir)" && pwd -P)

if [ "$own" != "$common" ]; then
  git --git-dir="$common" worktree remove "$wt"
  echo "CLEANUP=removed-worktree"
  exit 0
fi

cur=$(git -C "$wt" rev-parse --abbrev-ref HEAD)
left() { echo "$* ($wt left on $cur)" >&2; exit 3; }
for d in rebase-merge rebase-apply; do
  [ ! -e "$(cd "$wt" && git rev-parse --git-path "$d")" ] || left "the main checkout is mid-rebase"
done
[ -z "$(git -C "$wt" status --porcelain --untracked-files=normal)" ] || left "the main checkout has uncommitted changes"
git -C "$wt" switch -q main || left "could not switch to main"
git -C "$wt" pull -q --ff-only origin main || { echo "on main, but it could not fast-forward" >&2; exit 3; }
echo "CLEANUP=checkout-on-main"
