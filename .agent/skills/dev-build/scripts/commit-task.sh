#!/usr/bin/env bash
# Commit, park or drop one dev-build task's owned paths in the shared checkout (dev-build-waves design, "Editing and
# committing in the shared tree"). Builders commit only through this script; never git add -A / commit -a here.
#
#   bash commit-task.sh <ownership.json> <task> <msg-file> [<plan-file>] [-- <path>…]
#       Commits the task's changed owned paths (or only the listed ones, which must be owned) plus its ticked plan
#       boxes. Prints COMMIT=<sha> and PATHS=<paths>. Exit 3 "OUTSIDE OWNERSHIP: <path>" for a listed path outside
#       ownership, 4 when nothing changed, 1 on a technical failure (formatter not clean, index.lock kept, git error).
#   bash commit-task.sh --stash <ownership.json> <task>     park the changed owned paths, print STASH=<name>
#   bash commit-task.sh --pop <ownership.json> <task>       restore that named stash
#   bash commit-task.sh --discard <ownership.json> <task>   restore and clean the owned paths only
#
# Run it with the run's checkout as the working directory: `cd <checkout> && bash …/commit-task.sh …`. The checkout
# is the git repo of the working directory, and ownership.json must sit under that checkout's own git dir
# (`git rev-parse --git-path dev-build`, where phases/waves.md W1 puts it); any other ownership.json (say, a linked
# run worktree's, called from the main checkout) is refused with exit 2 before anything is touched. A relative plan
# path is read from the checkout's top.
#
# Steps of a commit: changed owned paths from git status; refuse outside paths; format them with
# `fix-changed.mjs --paths` through pod-lock.sh (must print "fix: clean.", or "fix: no changed files." when every path
# was deleted); then, under the git lock (lock.sh with
# LOCK_NAME=git, so commits never wait behind a test run): tick the task's "- [ ]" boxes in the plan, git add and
# git commit --only on exactly those paths, so what other tasks staged or edited stays as it is. The message ends
# with exactly one "Task: <t>" trailer (other Task: trailers dropped). Never amends: a re-run adds another commit.
#
# Env (tests): COMMIT_TASK_FIX replaces the formatter (called with the paths, must print "fix: clean."),
# COMMIT_TASK_RETRIES (default 30) and COMMIT_TASK_RETRY_SLEEP (default a random 0.2 to 1 s) tune the index.lock
# retries. 30 tries ride out a stray tool that runs plain `git status` (which takes index.lock) in a tight loop.
# Bash 3.2 compatible.

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

usage() {
  echo "usage: commit-task.sh <ownership.json> <task> <msg-file> [<plan-file>] [-- <path>…]" >&2
  echo "       commit-task.sh --stash|--pop|--discard <ownership.json> <task>" >&2
  exit 2
}
die() {
  echo "commit-task: $*" >&2
  exit 1
}
abspath() { (cd "$(dirname "$1")" 2>/dev/null && printf '%s/%s\n' "$(pwd -P)" "$(basename "$1")"); }

mode=commit
case "${1:-}" in
  --stash | --pop | --discard)
    mode=${1#--}
    shift
    ;;
esac
[ $# -ge 2 ] || usage
ownership_file=$(abspath "$1") || die "no such file: $1"
task=$2
shift 2
msg_file=
plan=
explicit=no
listed=()
if [ "$mode" = commit ]; then
  [ $# -ge 1 ] || usage
  msg_file=$(abspath "$1") || die "no such file: $1"
  shift
  if [ $# -ge 1 ] && [ "$1" != -- ]; then
    plan=$1
    shift
  fi
  if [ $# -ge 1 ]; then
    [ "$1" = -- ] || usage
    shift
    explicit=yes
    listed=("$@")
  fi
  [ -f "$msg_file" ] || die "no such file: $msg_file"
fi
[ -f "$ownership_file" ] || die "no such file: $ownership_file"

top=$(git rev-parse --show-toplevel 2>/dev/null) || die "not in a git checkout"
top=$(cd "$top" && pwd -P)
cd "$top" || die "cannot enter $top"
# ownership.json must belong to this checkout: under its own git dir's dev-build state.
state=$(git rev-parse --git-path dev-build 2>/dev/null) && state=$(cd "$state" 2>/dev/null && pwd -P) || state=
case "$ownership_file" in
  "$state"/*) [ -n "$state" ] ;;
  *) false ;;
esac || {
  echo "commit-task: $ownership_file does not belong to this checkout ($top); run it as" \
    "cd <checkout> && bash commit-task.sh … with that checkout's ownership.json" >&2
  exit 2
}
if [ -n "$plan" ]; then
  case "$plan" in /*) ;; *) plan=$top/$plan ;; esac
  plan=$(abspath "$plan") || die "no such file: $plan"
  [ -f "$plan" ] || die "no such file: $plan"
  case "$plan" in "$top"/*) plan=${plan#"$top"/} ;; *) die "plan file is outside the checkout: $plan" ;; esac
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/commit-task.XXXXXX") || die "mktemp failed"

# The git lock. LOCK_NAME is set only while lock.sh is read (never exported), so pod-lock.sh keeps its own lock.
load_git_lock() {
  local LOCK_NAME=git
  . "$here/../../shared-scripts/lock.sh"
}
load_git_lock
trap 'lock_release; rm -rf "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

g() { git --literal-pathspecs "$@"; }

# Owned paths (class tokens such as @deps skipped), NUL separated.
node -e '
  const [file, task] = process.argv.slice(1);
  const all = JSON.parse(require("fs").readFileSync(file, "utf8"));
  if (!Object.prototype.hasOwnProperty.call(all, task) || !Array.isArray(all[task])) {
    console.error(`commit-task: task ${task} is not in ${file}`);
    process.exit(1);
  }
  for (const p of all[task]) if (typeof p === "string" && p !== "" && !p.startsWith("@")) process.stdout.write(p + "\0");
' "$ownership_file" "$task" >"$work/owned" || exit 1
owned=()
while IFS= read -r -d '' p; do owned[${#owned[@]}]=$p; done <"$work/owned"

is_owned() {
  local o
  case "$1" in /* | .. | ../* | */.. | */../* | . | ./* | */./* | */.) return 1 ;; esac
  for o in ${owned[@]+"${owned[@]}"}; do
    case "$1" in "$o" | "${o%/}"/*) return 0 ;; esac
  done
  return 1
}

# changed <pathspec…>: fills $changed with the changed paths under those pathspecs (untracked files included).
changed=()
list_changed() {
  changed=()
  [ $# -gt 0 ] || return 0
  GIT_OPTIONAL_LOCKS=0 g status --porcelain -z --untracked-files=all -- "$@" >"$work/status" || die "git status failed"
  local entry rename=no
  while IFS= read -r -d '' entry; do
    if [ "$rename" = yes ]; then
      changed[${#changed[@]}]=$entry
      rename=no
      continue
    fi
    case "$entry" in R* | C*) rename=yes ;; esac
    changed[${#changed[@]}]=${entry:3}
  done <"$work/status"
}

# locked <function>: runs it under the git lock; while git reports index.lock, frees the lock, waits, tries again.
locked() {
  local tries=${COMMIT_TASK_RETRIES:-30} attempt=0 rc wait
  while :; do
    lock_acquire
    "$1" 2>"$work/err"
    rc=$?
    lock_release
    [ $rc -ne 0 ] || return 0
    if grep -q 'index\.lock' "$work/err" && [ "$attempt" -lt "$tries" ]; then
      attempt=$((attempt + 1))
      wait=${COMMIT_TASK_RETRY_SLEEP:-}
      if [ -z "$wait" ]; then
        wait=$((RANDOM % 9 + 2)) # tenths: 2..10, so 0.2 to 1.0 s
        if [ "$wait" -eq 10 ]; then wait=1.0; else wait=0.$wait; fi
      fi
      echo "commit-task: RETRY $attempt of $tries: index.lock is held; waiting $wait s" >&2
      sleep "$wait"
      continue
    fi
    cat "$work/err" >&2
    return 1
  done
}

stash_name="dev-build task $task"

do_stash() { g stash push -q -u -m "$stash_name" -- "${changed[@]}"; }

do_pop() {
  local line ref=
  while IFS= read -r line; do
    case "$line" in *": $stash_name")
      ref=${line%% *}
      break
      ;;
    esac
  done < <(git stash list --format='%gd %gs')
  if [ -z "$ref" ]; then
    echo "commit-task: no stash named \"$stash_name\"" >&2
    return 1
  fi
  git stash pop -q "$ref"
}

do_discard() {
  local p in_head=() not_head=()
  for p in "${changed[@]}"; do
    if git cat-file -e "HEAD:$p" 2>/dev/null; then in_head[${#in_head[@]}]=$p; else not_head[${#not_head[@]}]=$p; fi
  done
  if [ ${#in_head[@]} -gt 0 ]; then g restore --source=HEAD --staged --worktree -- "${in_head[@]}" || return 1; fi
  if [ ${#not_head[@]} -gt 0 ]; then
    g rm -q -f --cached --ignore-unmatch -- "${not_head[@]}" || return 1
    for p in "${not_head[@]}"; do rm -f -- "$p"; done
  fi
}

# Ticks every "- [ ]" box under "### Task <t>" (up to the next heading; fenced code is skipped).
tick_plan() {
  [ -n "$plan" ] || return 0
  awk -v t="$task" '
    /^[ \t]*```/ { fence = !fence }
    !fence && /^#+ / { in_task = ($0 == "### Task " t || index($0, "### Task " t ":") == 1) }
    in_task && !fence && /^[ \t]*- \[ \]/ { sub(/- \[ \]/, "- [x]") }
    { print }
  ' "$plan" >"$work/plan" || return 1
  cmp -s "$work/plan" "$plan" || cat "$work/plan" >"$plan"
}

do_commit() {
  local extra=() to_add=() p
  [ -z "$plan" ] || extra=("$plan")
  tick_plan || return 1
  # A staged rename's source is in neither the worktree nor the index: git add would reject it, but commit --only
  # still takes it (it is in HEAD), so it stays in the commit pathspec only.
  for p in "${changed[@]}"; do
    if [ -e "$p" ] || [ -L "$p" ] || [ -n "$(g ls-files -- "$p")" ]; then to_add[${#to_add[@]}]=$p; fi
  done
  if [ ${#to_add[@]} -gt 0 ] || [ ${#extra[@]} -gt 0 ]; then
    g add -- ${to_add[@]+"${to_add[@]}"} ${extra[@]+"${extra[@]}"} || return 1
  fi
  g commit -q --only -F "$work/msg" -- "${changed[@]}" ${extra[@]+"${extra[@]}"} || return 1
  git rev-parse HEAD >"$work/sha"
}

if [ "$mode" = pop ]; then
  locked do_pop || exit 1
  echo "STASH=$stash_name"
  exit 0
fi

if [ "$explicit" = yes ]; then
  for p in ${listed[@]+"${listed[@]}"}; do
    is_owned "$p" || {
      echo "OUTSIDE OWNERSHIP: $p" >&2
      exit 3
    }
  done
  list_changed ${listed[@]+"${listed[@]}"}
else
  list_changed ${owned[@]+"${owned[@]}"}
fi
# A rename can bring in a source path outside ownership.
for p in ${changed[@]+"${changed[@]}"}; do
  is_owned "$p" || {
    echo "OUTSIDE OWNERSHIP: $p" >&2
    exit 3
  }
done
if [ ${#changed[@]} -eq 0 ]; then
  echo "commit-task: nothing to $mode for task $task" >&2
  exit 4
fi

case "$mode" in
  stash)
    locked do_stash || exit 1
    echo "STASH=$stash_name"
    exit 0
    ;;
  discard)
    locked do_discard || exit 1
    echo "DISCARDED=${changed[*]}"
    exit 0
    ;;
esac

# Format and lint only these paths; another builder's half-written files are never touched. GIT_OPTIONAL_LOCKS=0:
# the formatter's own git calls must not take index.lock while other builders commit.
if [ -n "${COMMIT_TASK_FIX:-}" ]; then
  GIT_OPTIONAL_LOCKS=0 "$COMMIT_TASK_FIX" "${changed[@]}" >"$work/fix" 2>&1
else
  GIT_OPTIONAL_LOCKS=0 bash "$here/../../shared-scripts/pod-lock.sh" node scripts/fix-changed.mjs --paths "${changed[@]}" >"$work/fix" 2>&1
fi
fix_rc=$?
cat "$work/fix" >&2
# "fix: no changed files." means none of the paths still exists (a deletion-only task): nothing to format.
if [ $fix_rc -ne 0 ] || ! grep -qxE 'fix: (clean|no changed files)\.' "$work/fix"; then
  die "the formatter did not print \"fix: clean.\"; fix what it reports, then rerun"
fi

# The formatter may have undone a change.
list_changed "${changed[@]}"
if [ ${#changed[@]} -eq 0 ]; then
  echo "commit-task: nothing to commit for task $task after formatting" >&2
  exit 4
fi

# Exactly one "Task: <t>", last: drop any Task: line from the closing paragraph (never the subject), then append.
awk '
  { line[NR] = $0 }
  END {
    n = NR
    while (n > 0 && line[n] ~ /^[ \t]*$/) n--
    start = 1
    for (i = n; i > 1; i--) if (line[i] ~ /^[ \t]*$/) { start = i + 1; break }
    for (i = 1; i <= n; i++) if (!(i > 1 && i >= start && line[i] ~ /^Task:/)) print line[i]
  }
' "$msg_file" >"$work/msg.in" || die "cannot read $msg_file"
git interpret-trailers --where end --if-exists add --trailer "Task: $task" <"$work/msg.in" >"$work/msg" ||
  die "cannot add the Task trailer"

locked do_commit || die "commit failed"
echo "COMMIT=$(cat "$work/sha")"
echo "PATHS=${changed[*]}"
