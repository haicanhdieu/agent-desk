# Sourced by verify.sh and pr-gates.sh. Reads $jobs, the picker's "<class>|<package>|<file>::<pattern>" lines: one vitest
# run per class and package, naming its files and one -t pattern, so it runs the selected cases and nothing else.
job_lines() { printf '%s\n' "$jobs" | awk -F'|' -v c="$1" -v d="$2" '$1 == c && $2 == d'; } # job_lines <class> <dir>
job_files() { # job_files <class> <dir>: the files, relative to the package
  job_lines "$1" "$2" | cut -d'|' -f3- | sed "s#::.*##; s#^$2/##" | tr '\n' ' ' | sed 's/ $//'
}
job_pattern() { # job_pattern <class> <dir>: the -t pattern
  job_lines "$1" "$2" | cut -d'|' -f3- | sed 's/^[^:]*:://' | tr '\n' '|' | sed 's/|$//'
}
test_groups() { # test_groups <class>...: one "<class>|<dir>|<job id>" line per class and package with a selected case
  local c d
  for c in "$@"; do
    printf '%s\n' "$jobs" | awk -F'|' -v c="$c" '$1 == c { print $2 }' | uniq | while read -r d; do
      case $c in int) echo "$c|$d|${d//\//_}.testint" ;; *) echo "$c|$d|${d//\//_}.test" ;; esac
    done
  done
}
