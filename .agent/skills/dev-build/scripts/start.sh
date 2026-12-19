#!/usr/bin/env bash
# Open the checkout for a ticket's run and install deps: in place on a runner pod, else one run worktree.
#
#   bash start.sh <n> <fix|feat> <slug> [--in-place] [--touches <file>...]   new run: branch from fresh origin/main, then push it
#   bash start.sh <n> --resume <branch> [--in-place] [--touches <file>...]   continue a run that blocked
#
# <slug> is 1-4 lowercase words joined by "-" (letters and digits only). It is
# derived from untrusted issue text, so it is validated here and never passed
# through a shell unquoted. <branch> in resume mode is (fix|feat)/<n>-<slug> and
# must be on origin. There are no unit or task branches: one run is one branch.
#
# Without --in-place: a run worktree at <root>-wt/<n>. With --in-place: the
# repo checkout itself (a pod that has one clean tree): it must have no changes,
# untracked files included (ignored ones are fine; exit 3), the branch is cut with `git switch -c` from fresh origin/main
# (resume: tracks the remote branch), deps install with --frozen-lockfile. The
# start.sh turns --in-place on itself when scripts/detect-env.sh says mode=runner-pod (the pod has one checkout on its
# volume with node_modules installed; a second worktree would need a second install the pod's memory cannot spare);
# elsewhere pass --in-place by hand or not.
# --touches lists the files the run edits; if one is under .agent/skills/dev-build/
# the run falls back to a worktree (the checkout holds the scripts that are running).
#
# New run: refuses an existing branch or worktree (someone else owns it). Resume:
# reuses the pushed branch; the caller (phases/1-triage.md) has already checked
# that dev-build itself blocked this ticket. The branch is NOT rebased; BEHIND
# says how far origin/main has moved.
#
# Prints, on the last lines:
#   BRANCH=<branch>
#   CHECKOUT=<abs path of the checkout>
#   WORKTREE=<abs path>   (same value as CHECKOUT, kept for one release)
#   MODE=new|resume
#   BASE=origin/main
#   BEHIND=<commits on BASE the branch lacks>   (resume only)
#   AHEAD=<commits the branch has on top of BASE>   (resume only)
#
# Run it from the main checkout. Exit 2 = bad input, 3 = refused (owned/dirty/diverged).
set -euo pipefail

usage() { sed -n '2,34p' "$0" >&2; exit 2; }
[ $# -ge 2 ] || usage
n=$1
[[ $n =~ ^[0-9]+$ ]] || { echo "issue number must be digits: $n" >&2; exit 2; }

lib=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P) # before any cd; physical, so ../ works through .claude/skills
root=$(git rev-parse --show-toplevel)
slug_re='[a-z0-9]+(-[a-z0-9]+){0,3}'

# Positional words first, then --in-place and --touches <files...>. Anything else
# (the removed --integration, --unit, --task, --base included) is a usage error.
pos=()
in_place=0
touches=""
shift
while [ $# -gt 0 ]; do
  case $1 in
    --in-place) in_place=1; shift ;;
    --touches)
      shift
      while [ $# -gt 0 ] && [[ $1 != --* ]]; do touches="$touches $1"; shift; done
      ;;
    --integration | --unit | --task | --base) usage ;;
    *) pos+=("$1"); shift ;;
  esac
done

# On a runner pod the run is always in place, whatever the caller passed or forgot.
detect="$lib/../../../../scripts/detect-env.sh"
env_mode=unknown
[ ! -f "$detect" ] || env_mode=$(bash "$detect" 2>/dev/null | sed -n 's/^mode=//p')
if [ "$in_place" = 0 ] && [ "$env_mode" = runner-pod ]; then
  echo "runner pod: working in place on $root" >&2
  in_place=1
fi

if [ "$in_place" = 1 ]; then
  case $touches in
    *.agent/skills/dev-build/*)
      echo "not in place: the run touches $root/.agent/skills/dev-build/, which holds the running scripts; using a run worktree" >&2
      if [ "$env_mode" = runner-pod ]; then
        echo "WARNING: this is a runner pod. The run worktree gets its own install, and its gates run there, not on $root." >&2
      fi
      in_place=0
      ;;
  esac
fi

install_deps() { # $1 checkout
  cd "$1"
  # In a runner pod, one install or test run at a time (pod-lock.sh).
  if [ "$in_place" = 1 ]; then
    bash "$lib/../../shared-scripts/pod-lock.sh" pnpm install --frozen-lockfile
  elif command -v devbox >/dev/null 2>&1; then
    bash "$lib/../../shared-scripts/pod-lock.sh" devbox run -- pnpm install
  else
    bash "$lib/../../shared-scripts/pod-lock.sh" pnpm install
  fi
}

refuse_existing() { # $1 branch, $2 worktree path (empty: in place)
  if git show-ref --verify --quiet "refs/heads/$1" ||
    git ls-remote --exit-code --heads origin "$1" >/dev/null 2>&1; then
    echo "branch already exists: $1 (use --resume only if dev-build blocked this ticket)" >&2
    exit 3
  fi
  [ -z "$2" ] || [ ! -e "$2" ] || { echo "worktree path already exists: $2" >&2; exit 3; }
}

require_clean() {
  # Untracked files count too (as at the wave barrier and in commit-task.sh); ignored files do not.
  [ -z "$(git status --porcelain --untracked-files=normal)" ] ||
    { echo "tree at $root has uncommitted changes; not starting in place" >&2; exit 3; }
}

# Where HEAD was, so a failed in-place start can go back.
prev_ref() { git symbolic-ref --quiet --short HEAD || git rev-parse HEAD; }

emit() { # $1 branch, $2 checkout, $3 mode
  echo "BRANCH=$1"
  echo "CHECKOUT=$2"
  echo "WORKTREE=$2"
  echo "MODE=$3"
  echo "BASE=origin/main"
}

if [ "${pos[0]:-}" = "--resume" ]; then
  [ ${#pos[@]} -eq 2 ] || usage
  branch=${pos[1]}
  [[ $branch =~ ^(fix|feat)/$n-$slug_re$ ]] ||
    { echo "branch must be (fix|feat)/$n-<slug>: $branch" >&2; exit 2; }
  wt="$root-wt/$n"

  git ls-remote --exit-code --heads origin "$branch" >/dev/null 2>&1 ||
    { echo "branch is not on origin, nothing to resume: $branch" >&2; exit 3; }
  [ "$in_place" = 0 ] || require_clean
  git fetch origin main "$branch"
  remote=$(git rev-parse "origin/$branch")

  if git show-ref --verify --quiet "refs/heads/$branch"; then
    local_sha=$(git rev-parse "$branch")
    if [ "$local_sha" != "$remote" ] && ! git merge-base --is-ancestor "$remote" "$local_sha"; then
      echo "local $branch has diverged from origin/$branch; not touching it" >&2
      exit 3
    fi
  fi

  if [ "$in_place" = 1 ]; then
    wt=$root
    prev=$(prev_ref)
    created=0
    if git show-ref --verify --quiet "refs/heads/$branch"; then
      git switch -q "$branch" 2>/dev/null ||
        { echo "$branch is checked out in another worktree" >&2; exit 3; }
    else
      git switch -q --track -c "$branch" "origin/$branch"
      created=1
    fi
    if ! (install_deps "$wt"); then
      git switch -q "$prev"
      [ "$created" = 0 ] || git branch -D "$branch" >/dev/null
      echo "install failed; went back to $prev, safe to retry" >&2
      exit 1
    fi
  elif [ -e "$wt" ]; then
    # Reuse only our own clean worktree on this exact branch.
    [ "$(git -C "$wt" rev-parse --abbrev-ref HEAD 2>/dev/null || true)" = "$branch" ] &&
      [ -z "$(git -C "$wt" status --porcelain)" ] ||
      { echo "worktree $wt exists but is not a clean checkout of $branch" >&2; exit 3; }
    install_deps "$wt"
  elif git show-ref --verify --quiet "refs/heads/$branch"; then
    git worktree add "$wt" "$branch" ||
      { echo "$branch is checked out in another worktree" >&2; exit 3; }
    install_deps "$wt"
  else
    git worktree add --track -b "$branch" "$wt" "origin/$branch"
    install_deps "$wt"
  fi

  behind=$(git rev-list --count "$branch..origin/main")
  ahead=$(git rev-list --count "origin/main..$branch")
  emit "$branch" "$wt" resume
  echo "BEHIND=$behind"
  echo "AHEAD=$ahead"
  exit 0
fi

[ ${#pos[@]} -eq 2 ] || usage
type=${pos[0]} slug=${pos[1]}
[[ $type == fix || $type == feat ]] || { echo "type must be fix or feat: $type" >&2; exit 2; }
[[ $slug =~ ^$slug_re$ ]] || { echo "slug must be 1-4 kebab-case words: $slug" >&2; exit 2; }

branch="$type/$n-$slug"

if [ "$in_place" = 1 ]; then
  refuse_existing "$branch" ""
  require_clean
  prev=$(prev_ref)
  git fetch origin main
  git switch -q --no-track -c "$branch" origin/main
  # The run's branch goes up before any work starts. A failure must not leave a
  # branch that refuses the retry; the branch was created just above.
  if ! git push -u origin "$branch"; then
    git switch -q "$prev"
    git branch -D "$branch" >/dev/null
    echo "push failed; went back to $prev and removed the new branch, safe to retry" >&2
    exit 1
  fi
  if ! (install_deps "$root"); then
    git switch -q "$prev"
    git branch -D "$branch" >/dev/null
    git push -q origin --delete "$branch" || true
    echo "install failed; went back to $prev and removed the new branch, safe to retry" >&2
    exit 1
  fi
  emit "$branch" "$root" new
  exit 0
fi

wt="$root-wt/$n"
refuse_existing "$branch" "$wt"

git fetch origin main
git worktree add -b "$branch" "$wt" origin/main

# The run's branch goes up before any work starts; the run keeps pushing it as work lands.
# A failed push must not leave a branch that refuses the retry. Both were created just above.
if ! git -C "$wt" push -u origin "$branch"; then
  git worktree remove --force "$wt"
  git branch -D "$branch"
  echo "push failed; removed the new worktree and branch, safe to retry" >&2
  exit 1
fi

install_deps "$wt"
emit "$branch" "$wt" new
