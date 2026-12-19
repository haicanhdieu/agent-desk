#!/usr/bin/env bash
# Set up (or reuse) the checkout for a PR, rebase it on the fresh target branch
# (the branch the PR merges into), and install deps. Run it again later in the
# same run when the target moves.
#
#   bash sync.sh <pr-number> <head-branch> <base-branch>
#
# Both branch names come from the PR, so they are untrusted: they are validated
# here and always quoted. Both must already be on origin. <head-branch> gets
# rewritten, so it may not be main, master or the base.
#
# Reuses a worktree that already has the branch checked out (dev-build's, or one a
# blocked dev-review run left) only if it is clean and not mid-rebase. Otherwise
# creates <root>-wt/pr-<pr>. A local branch that has diverged from origin, or has
# unpushed commits, is refused. It never pushes, resets or stashes anything.
#
# On a runner pod (scripts/detect-env.sh) it works IN PLACE on the main checkout
# instead: the pod has one checkout with node_modules installed, and a second
# install costs memory the pod's fixed limit cannot spare. That makes the main
# checkout the PR under review, and the skill runs from it, so it keeps a run
# worktree when the base is not main or the PR changes anything under
# .agent/, .claude/ or scripts/, an AGENTS.md or CLAUDE.md, or
# .mcp.json; a checkout already on such a branch is switched to main first (clean
# tree only). Installs on a pod use --frozen-lockfile. When one fails in place,
# the checkout goes back to where it was and this run's own branch or rebase is
# undone, so the same command can be retried.
#
# Prints, on the last lines:
#   WORKTREE=<abs path>
#   BRANCH=<head-branch>
#   BASE=<base-branch>
#   MODE=new|reused
#   IN_PLACE=yes|no                       (yes: WORKTREE is the main checkout; never remove it)
#   REBASE=clean|up-to-date|conflicts
#   CONFLICTS=<space-separated paths>      (conflicts only)
#   HEAD=<sha>
#   PUSH_NEEDED=yes|no                      (local HEAD differs from origin/<branch>)
#   then the lines of flags.sh               (not on conflicts)
#
# Run it from the main checkout. Exit 2 = bad input, 3 = refused (dirty, diverged,
# owned elsewhere), 4 = rebase stopped on conflicts: the worktree is left
# mid-rebase for the Branch syncer.
set -euo pipefail

usage() { sed -n '2,44p' "$0" >&2; exit 2; }
[ $# -eq 3 ] || usage
pr=$1 branch=$2 base=$3
[[ $pr =~ ^[0-9]+$ ]] || { echo "PR number must be digits: $pr" >&2; exit 2; }
for name in "$branch" "$base"; do
  [[ $name =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ && $name != *..* && $name != */ ]] ||
    { echo "unsafe branch name: $name" >&2; exit 2; }
  git check-ref-format --branch "$name" >/dev/null 2>&1 ||
    { echo "invalid branch name: $name" >&2; exit 2; }
done
[[ $branch != main && $branch != master && $branch != "$base" ]] ||
  { echo "refusing to rewrite $branch" >&2; exit 2; }

here=$(cd "$(dirname "$0")" && pwd -P) # physical, so ../ works through .claude/skills
root=$(git rev-parse --show-toplevel)

for name in "$branch" "$base"; do
  git ls-remote --exit-code --heads origin "refs/heads/$name" >/dev/null 2>&1 ||
    { echo "branch is not on origin: $name" >&2; exit 3; }
done
git fetch origin "$base" "$branch"
remote=$(git rev-parse "origin/$branch")

# Is <local sha> safe to use against origin? equal is fine, behind is
# fast-forwarded later, ahead and diverged are refused.
relation() {
  local l=$1
  if [ "$l" = "$remote" ]; then echo equal
  elif git merge-base --is-ancestor "$remote" "$l"; then echo ahead
  elif git merge-base --is-ancestor "$l" "$remote"; then echo behind
  else echo diverged; fi
}

pod=no
detect=$here/../../../../scripts/detect-env.sh
# Read all of its output: under pipefail an early `grep -q` kills it with SIGPIPE and the pod is not seen.
if [ -f "$detect" ] && [ "$(bash "$detect" 2>/dev/null | sed -n 's/^mode=//p')" = runner-pod ]; then pod=yes; fi

# A file that Claude Code or this skill would read or run from the checkout.
runs_the_review() {
  case "$1" in
    .agent/* | .claude/* | scripts/* | .mcp.json) return 0 ;;
    AGENTS.md | */AGENTS.md | CLAUDE.md | */CLAUDE.md) return 0 ;;
  esac
  return 1
}

# Why this PR must not be checked out in place; empty if it may be. File names are
# data: matched with shell patterns, never evaluated.
unsafe=""
if [ "$pod" = yes ]; then
  if [ "$base" != main ]; then
    unsafe="the base is $base, not main"
  else
    while IFS= read -r -d '' f; do
      if runs_the_review "$f"; then unsafe="the PR changes $f"; break; fi
    done < <(git diff -z --name-only --no-renames "origin/$base...origin/$branch")
  fi
fi

require_idle() { # $1 checkout
  local d
  for d in rebase-merge rebase-apply; do
    [ ! -e "$(cd "$1" && git rev-parse --git-path "$d")" ] ||
      { echo "worktree $1 is mid-rebase; not touching it" >&2; exit 3; }
  done
  [ -z "$(git -C "$1" status --porcelain --untracked-files=normal)" ] ||
    { echo "worktree $1 has uncommitted changes; not touching it" >&2; exit 3; }
}

refuse_unsafe_relation() { # $1 local sha
  case "$(relation "$1")" in
    diverged) echo "local $branch has diverged from origin/$branch; not touching it" >&2; exit 3 ;;
    ahead) echo "local $branch has unpushed commits that nobody verified; not touching it" >&2; exit 3 ;;
  esac
}

# Find a worktree that has the branch checked out.
wt=""
cur=""
while IFS= read -r line; do
  case "$line" in
    "worktree "*) cur=${line#worktree } ;;
    "branch refs/heads/$branch") wt=$cur ;;
  esac
done < <(git worktree list --porcelain)

if [ -n "$unsafe" ]; then
  echo "runner pod: not in place: $unsafe; using a run worktree" >&2
  if [ "$wt" = "$root" ]; then
    require_idle "$root"
    git switch -q main || { echo "could not switch $root to main" >&2; exit 3; }
    echo "runner pod: switched the checkout to main, so the run does not use $branch's own files" >&2
    wt=""
  fi
fi

in_place=no
if [ "$pod" = yes ] && [ -z "$unsafe" ] && { [ -z "$wt" ] || [ "$wt" = "$root" ]; }; then
  in_place=yes
fi

prev="" created=no
if [ "$in_place" = yes ]; then
  mode=new
  [ -z "$wt" ] || mode=reused
  wt=$root
  require_idle "$root"
  prev=$(git symbolic-ref --quiet --short HEAD || git rev-parse HEAD)
  if git show-ref --verify --quiet "refs/heads/$branch"; then
    refuse_unsafe_relation "$(git rev-parse "refs/heads/$branch")"
    git switch -q "$branch"
  else
    git switch -q --track -c "$branch" "origin/$branch"
    created=yes
  fi
elif [ -n "$wt" ]; then
  mode=reused
  require_idle "$wt"
else
  mode=new
  wt="$root-wt/pr-$pr"
  [ ! -e "$wt" ] || { echo "path exists but does not hold $branch: $wt" >&2; exit 3; }
  if git show-ref --verify --quiet "refs/heads/$branch"; then
    [ "$(relation "$(git rev-parse "$branch")")" != diverged ] ||
      { echo "local $branch has diverged from origin/$branch; not touching it" >&2; exit 3; }
    git worktree add "$wt" "$branch"
  else
    git worktree add --track -b "$branch" "$wt" "origin/$branch"
  fi
fi

refuse_unsafe_relation "$(git -C "$wt" rev-parse HEAD)"
[ "$(relation "$(git -C "$wt" rev-parse HEAD)")" != behind ] || git -C "$wt" merge --ff-only "origin/$branch"
before_rebase=$(git -C "$wt" rev-parse HEAD)

# In place, and only after a switch away from another ref: go back there, undoing only what this run made.
go_back() {
  git switch -q "$prev"
  if [ "$created" = yes ]; then
    git branch -q -D "$branch"
  else
    git branch -q -f "$branch" "$before_rebase"
  fi
}

mid_rebase() {
  [ -e "$(cd "$wt" && git rev-parse --git-path rebase-merge)" ] ||
    [ -e "$(cd "$wt" && git rev-parse --git-path rebase-apply)" ]
}

if git -C "$wt" merge-base --is-ancestor "origin/$base" HEAD; then
  rebase=up-to-date
elif git -C "$wt" rebase "origin/$base"; then
  rebase=clean
else
  if ! mid_rebase; then
    if [ "$in_place" = yes ] && [ "$prev" != "$branch" ]; then go_back; fi
    echo "rebase failed without stopping on conflicts" >&2
    exit 1
  fi
  conflicts=$(git -C "$wt" diff --name-only --diff-filter=U | tr '\n' ' ')
  echo "WORKTREE=$wt"
  echo "BRANCH=$branch"
  echo "BASE=$base"
  echo "MODE=$mode"
  echo "IN_PLACE=$in_place"
  echo "REBASE=conflicts"
  echo "CONFLICTS=${conflicts% }"
  exit 4
fi

install=("$here/pod-run.sh" "$wt" install)
[ "$pod" = no ] || install+=(--frozen-lockfile)
if ! bash "${install[@]}"; then
  if [ "$in_place" = yes ] && [ "$prev" != "$branch" ]; then
    if go_back; then
      echo "install failed; went back to $prev, safe to retry" >&2
    else
      echo "install failed, and could not go back to $prev; the checkout is on $branch" >&2
    fi
  else
    echo "install failed in $wt, which stays on $branch" >&2
  fi
  exit 1
fi

head=$(git -C "$wt" rev-parse HEAD)
echo "WORKTREE=$wt"
echo "BRANCH=$branch"
echo "BASE=$base"
echo "MODE=$mode"
echo "IN_PLACE=$in_place"
echo "REBASE=$rebase"
echo "HEAD=$head"
echo "PUSH_NEEDED=$([ "$head" = "$remote" ] && echo no || echo yes)"
bash "$here/flags.sh" "$wt" "$base"
