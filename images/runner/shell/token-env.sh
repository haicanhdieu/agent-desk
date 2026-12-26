# shellcheck shell=sh
# Gives every CLI in a run pod the workspace token, without a wrapper (ADR 0107): reads $AGENTDESK_TOKEN_FILE and exports
# it under each name in the comma list $AGENTDESK_CLI_TOKEN_ENV. Sourced, never run: by the entrypoint and then by every
# new shell (BASH_ENV, /etc/profile.d, /etc/bash.bashrc), so a shell started after a rotation has the new token.
# It runs inside other people's shells, `sh` login shells included: POSIX only, it prints nothing and never fails the
# shell, and tracing is off while the token is in a variable. A missing or empty file and a bad name are skipped.
# It also puts the tools installed at pod start back on PATH: /etc/profile resets PATH in a login shell, such as a new
# window of the attached terminal, and the CLIs are run directly from there.

if [ -n "${HOME:-}" ] && [ -d "$HOME/.agentdesk/bin" ]; then
  case ":${PATH:-}:" in
    *":$HOME/.agentdesk/bin:"*) ;;
    *) PATH="$HOME/.agentdesk/bin${PATH:+:$PATH}" ;;
  esac
fi

agentdesk_trace=''
case $- in *x*)
  agentdesk_trace=1
  set +x
  ;;
esac

if [ -n "${AGENTDESK_TOKEN_FILE:-}" ] && [ -f "$AGENTDESK_TOKEN_FILE" ] && [ -r "$AGENTDESK_TOKEN_FILE" ]; then
  agentdesk_token=''
  # `read` fails on a last line without a newline, and still sets the variable.
  IFS= read -r agentdesk_token < "$AGENTDESK_TOKEN_FILE" || :
  agentdesk_token=${agentdesk_token%"$(printf '\r')"}
  agentdesk_names=${AGENTDESK_CLI_TOKEN_ENV:-}
  while [ -n "$agentdesk_token" ] && [ -n "$agentdesk_names" ]; do
    agentdesk_name=${agentdesk_names%%,*}
    case $agentdesk_names in
      *,*) agentdesk_names=${agentdesk_names#*,} ;;
      *) agentdesk_names='' ;;
    esac
    case $agentdesk_name in
      '' | [0-9]* | *[!A-Za-z0-9_]*) ;;
      # `command`: in `sh`, a failing `export` would otherwise end the shell.
      *) command export "$agentdesk_name=$agentdesk_token" 2> /dev/null || : ;;
    esac
  done
  unset agentdesk_token agentdesk_names agentdesk_name
fi

if [ -n "$agentdesk_trace" ]; then
  unset agentdesk_trace
  set -x
else
  unset agentdesk_trace
fi
