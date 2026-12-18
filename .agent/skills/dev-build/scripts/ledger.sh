#!/usr/bin/env bash
# The run's ledger: one short markdown file that every agent of a dev-build or dev-review run reads first and keeps
# current. Sections: Rules (binding), Now, Tasks, Checks, Notes (max 5). Every write takes the `ledger` lock (lock.sh),
# so builders in one wave can write at the same time.
#
# It lives on disk that outlives the pod's processes, never in /tmp (an OOM kill restarts the pod and wipes /tmp):
# <git common dir of this checkout>/dev-build/runs/<owner-repo>/<issue|pr>-<n>.md, or under $DEV_RUN_STATE_DIR when
# set. Next to it, <issue|pr>-<n>.d/ holds the run's other state (findings, verify logs, decisions): `state` prints it.
#
#   ledger.sh path  <owner/repo> <issue|pr> <n>                 print the ledger's path
#   ledger.sh state <file>                                      make and print the run's state folder (STATE=, IDLE_MIN=,
#                                                               then one FILE=<name> line per file in it, oldest first)
#   ledger.sh init  <file> <ref> <kind> <branch> [pr]           create it unless it exists (NEW=yes|no)
#   ledger.sh set   <file> <kind|branch|pr> <value>             change one field of the title line
#   ledger.sh rule  <file> <R|D> <source>     < text            add a rule (R) or decision (D); prints its id
#   ledger.sh now   <file> <phase> <next>                       replace the Now section
#   ledger.sh task  <file> <id>               < title           add a task line (prints EXISTS if it is there)
#   ledger.sh tick  <file> <id> <sha>                           mark a task done with its commit
#   ledger.sh block <file> <id>               < reason          mark a task blocked, with why
#   ledger.sh check <file> <label> <x|-> [value]                set or add a check line
#   ledger.sh note  <file> <role>             < text            add a note, newest first, keep 5
#
# Free text (rule, title, reason, note) comes on stdin and is never run by a shell: newlines become spaces, and
# empty or over 240 characters is refused. <kind> is bug, feature, review or unknown; <branch> may be - (none yet).
# Exit: 0 ok, 2 bad input, 3 no ledger, 4 no such task.
# IDLE_MIN is the minutes since the ledger, its watchdog state or a state file last changed: a live run's watchdog
# writes every 15 minutes, so 20 or more on a ledger whose run is not done means the run that wrote it died.
set -euo pipefail

die() { echo "ledger: $2" >&2; exit "$1"; }
max_text=240
cmd=${1:-}

if [ "$cmd" = path ]; then
  [ $# -eq 4 ] || die 2 "usage: path <owner/repo> <issue|pr> <n>"
  [[ $2 =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || die 2 "bad repo: $2"
  [[ $3 =~ ^(issue|pr)$ ]] || die 2 "bad kind: $3"
  [[ $4 =~ ^[0-9]+$ ]] || die 2 "bad number: $4"
  base=${DEV_RUN_STATE_DIR:-}
  if [ -z "$base" ]; then
    common=$(git -C "$(dirname "$0")" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) ||
      die 2 "not in a git checkout and DEV_RUN_STATE_DIR is not set: no persistent place for the ledger"
    base=$common/dev-build/runs
  fi
  echo "${base%/}/${2/\//-}/$3-$4.md"
  exit 0
fi

file=${2:-}
[ -n "$file" ] || die 2 "usage: ledger.sh <command> <file> …"
now=$(date -u +%Y-%m-%dT%H:%MZ)

if [ "$cmd" = state ]; then
  [ $# -eq 2 ] || die 2 "usage: state <file>"
  [ -f "$file" ] || die 3 "no ledger at $file"
  state=${file%.md}.d
  mkdir -p "$state"
  mtime() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1"; }
  newest=$(mtime "$file")
  for f in "$file.watchdog.json" "$state"/*; do
    [ -f "$f" ] || continue
    t=$(mtime "$f"); [ "$t" -le "$newest" ] || newest=$t
  done
  echo "STATE=$state"
  echo "IDLE_MIN=$(( ($(date +%s) - newest) / 60 ))"
  for f in "$state"/*; do if [ -f "$f" ]; then printf '%s\t%s\n' "$(mtime "$f")" "$(basename "$f")"; fi; done |
    sort -n | while IFS="$(printf '\t')" read -r _ name; do echo "FILE=$name"; done
  exit 0
fi

# Reads stdin into one trimmed line, or dies.
text_in() {
  local s
  s=$(tr '\n\r\t' '   ' | tr -s ' ')
  s=${s# }
  s=${s% }
  [ -n "$s" ] || die 2 "empty text"
  [ "${#s}" -le "$max_text" ] || die 2 "text over $max_text characters: keep it to one short line"
  printf %s "$s"
}
one_line() { [[ $1 != *$'\n'* && -n $1 ]] || die 2 "bad value: must be one non-empty line"; }
id_ok() { [[ $1 =~ ^[A-Za-z0-9.-]+$ ]] || die 2 "bad id: $1"; }
kind_ok() { [[ $1 =~ ^(bug|feature|review|unknown)$ ]] || die 2 "bad kind: $1"; }
branch_ok() { [[ $1 =~ ^[A-Za-z0-9._/-]+$ ]] || die 2 "bad branch: $1"; }

LOCK_NAME=ledger
# shellcheck source=lock.sh
. "$(dirname "$0")/lock.sh"

if [ "$cmd" = init ]; then
  [ $# -ge 5 ] && [ $# -le 6 ] || die 2 "usage: init <file> <ref> <kind> <branch> [pr]"
  [[ $3 =~ ^(#|PR\ #)[0-9]+$ ]] || die 2 "bad ref: $3"
  kind_ok "$4"
  branch_ok "$5"
  pr=${6:-none}
  one_line "$pr"
  lock_acquire
  trap lock_release EXIT
  if [ -e "$file" ]; then
    printf 'LEDGER=%s\nNEW=no\n' "$file"
    exit 0
  fi
  mkdir -p "$(dirname "$file")"
  cat >"$file" <<EOF
# Ledger $3 · $4 · $5 · PR $pr
Updated $now

## Rules (must follow · orchestrator edits only)
- (none yet)

## Now
Phase -
Next: -

## Tasks (agent ticks its own line)
- (none yet)

## Checks
- (none yet)

## Notes (max 5 · one line · newest first · replace stale)
- (none yet)
EOF
  printf 'LEDGER=%s\nNEW=yes\n' "$file"
  exit 0
fi

# Every other command edits an existing ledger: read its input first, then rewrite it under the lock.
export L_MODE=$cmd L_NOW=$now
case "$cmd" in
  set)
    [ $# -eq 4 ] || die 2 "usage: set <file> <kind|branch|pr> <value>"
    case "$3" in kind) kind_ok "$4" ;; branch) branch_ok "$4" ;; pr) one_line "$4" ;; *) die 2 "bad field: $3" ;; esac
    export L_A=$3 L_B=$4 ;;
  rule)
    [ $# -eq 4 ] || die 2 "usage: rule <file> <R|D> <source> < text"
    [[ $3 =~ ^[RD]$ ]] || die 2 "bad rule kind: $3 (R or D)"
    one_line "$4"; export L_A=$3 L_B=$4 L_TEXT; L_TEXT=$(text_in) ;;
  now)
    [ $# -eq 4 ] || die 2 "usage: now <file> <phase> <next>"
    one_line "$3"; one_line "$4"; export L_A=$3 L_B=$4 ;;
  task | block)
    [ $# -eq 3 ] || die 2 "usage: $cmd <file> <id> < text"
    id_ok "$3"; export L_A=$3 L_TEXT; L_TEXT=$(text_in) ;;
  tick)
    [ $# -eq 4 ] || die 2 "usage: tick <file> <id> <sha>"
    id_ok "$3"; [[ $4 =~ ^[0-9a-f]{7,40}$ ]] || die 2 "bad sha: $4"; export L_A=$3 L_B=$4 ;;
  check)
    [ $# -ge 4 ] && [ $# -le 5 ] || die 2 "usage: check <file> <label> <x|-> [value]"
    [[ $3 =~ ^[A-Za-z0-9\ ./_@-]+$ ]] || die 2 "bad label: $3"
    [[ $4 =~ ^[x-]$ ]] || die 2 "bad state: $4 (x or -)"
    [ $# -eq 4 ] || one_line "$5"
    export L_A=$3 L_B=$4 L_C=${5:-} ;;
  note)
    [ $# -eq 3 ] || die 2 "usage: note <file> <role> < text"
    [[ $3 =~ ^[A-Za-z0-9.\ -]+$ ]] || die 2 "bad role: $3"; export L_A=$3 L_TEXT; L_TEXT=$(text_in) ;;
  *) die 2 "unknown command: $cmd" ;;
esac

lock_acquire
trap 'lock_release; rm -f "$file.tmp.$$"' EXIT
[ -f "$file" ] || die 3 "no ledger at $file"

# Parse into a header and sections, change one section, write it all back. Values come through ENVIRON, so awk
# never reads escapes in them; matching uses index/substr, never a regex built from a value.
set +e
awk '
  BEGIN { m = ENVIRON["L_MODE"]; a = ENVIRON["L_A"]; b = ENVIRON["L_B"]; c = ENVIRON["L_C"]; t = ENVIRON["L_TEXT"] }
  /^## / { n++; head[n] = $0; split($0, w, " "); key[w[2]] = n; cnt[n] = 0; next }
  {
    if (!n) { if ($0 != "") hdr[++nh] = $0 }
    else if ($0 != "" && $0 != "- (none yet)") body[n, ++cnt[n]] = $0
  }
  function add(s, line) { body[s, ++cnt[s]] = line }
  # Index of the task line for id a, or 0. A task line is "- [s] <id> <sha|-> <title>[ · <reason>]".
  function find_task(s,   i, p) {
    for (i = 1; i <= cnt[s]; i++) { p = substr(body[s, i], 7); if (index(p, a " ") == 1) return i }
    return 0
  }
  # The reason starts at the last " · "; index() only, so it works whether awk counts bytes or characters.
  function title_of(line, blocked,   rest, i, last, sep) {
    rest = substr(line, 7 + length(a) + 1)
    rest = substr(rest, index(rest, " ") + 1)
    if (blocked) { sep = " · "; last = 0
      while ((i = index(substr(rest, last + 1), sep)) > 0) last += i
      if (last) rest = substr(rest, 1, last - 1) }
    return rest
  }
  END {
    for (i = 1; i <= nh; i++) if (index(hdr[i], "Updated ") == 1) hdr[i] = "Updated " ENVIRON["L_NOW"]
    # Title line: "# Ledger <ref> · <kind> · <branch> · PR <pr>".
    if (m == "set") { split(hdr[1], h, " · "); if (a == "kind") h[2] = b; if (a == "branch") h[3] = b; if (a == "pr") h[4] = "PR " b
      hdr[1] = h[1] " · " h[2] " · " h[3] " · " h[4] }
    if (m == "rule") { s = key["Rules"]; k = 0; for (i = 1; i <= cnt[s]; i++) if (body[s, i] ~ ("^- " a "[0-9]+ ")) k++
      add(s, "- " a (k + 1) " " t " (" b ")"); print a (k + 1) > "/dev/stderr" }
    if (m == "now") { s = key["Now"]; cnt[s] = 0; add(s, "Phase " a); add(s, "Next: " b) }
    if (m == "task") { s = key["Tasks"]; if (find_task(s)) print "EXISTS" > "/dev/stderr"; else add(s, "- [ ] " a " - " t) }
    if (m == "tick" || m == "block") { s = key["Tasks"]; i = find_task(s); if (!i) { exit 4 }
      line = body[s, i]; ti = title_of(line, substr(line, 4, 1) == "!")
      if (m == "tick") body[s, i] = "- [x] " a " " b " " ti
      else { split(substr(line, 7 + length(a) + 1), f, " "); body[s, i] = "- [!] " a " " f[1] " " ti " · " t } }
    if (m == "check") { s = key["Checks"]; line = "- [" (b == "x" ? "x" : " ") "] " a (c != "" ? ": " c : ""); found = 0
      for (i = 1; i <= cnt[s]; i++) { p = substr(body[s, i], 7); if (p == a || index(p, a ": ") == 1) { body[s, i] = line; found = 1 } }
      if (!found) add(s, line) }
    if (m == "note") { s = key["Notes"]; k = cnt[s] < 4 ? cnt[s] : 4; for (i = k; i >= 1; i--) body[s, i + 1] = body[s, i]
      body[s, 1] = "- " t " (" a ")"; cnt[s] = k + 1 }
    for (i = 1; i <= nh; i++) print hdr[i]
    for (j = 1; j <= n; j++) { print ""; print head[j]
      if (!cnt[j]) print "- (none yet)"; else for (i = 1; i <= cnt[j]; i++) print body[j, i] }
  }
' "$file" >"$file.tmp.$$" 2>"$file.out.$$"
rc=$?
set -e
out=$(cat "$file.out.$$"); rm -f "$file.out.$$"
[ "$rc" -eq 0 ] || { [ "$rc" -eq 4 ] && die 4 "no task $L_A"; die 1 "awk failed: $out"; }
mv "$file.tmp.$$" "$file"
[ -z "$out" ] || echo "$out"
