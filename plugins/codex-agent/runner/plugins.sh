# Sourced by entrypoint.sh in its plugins phase (ADR-0107). Needs LIB_DIR, REPO_DIR and the agent-neutral run_plugin_cmd
# (runs a command with a time limit and prefixes its output with "plugin| " so it cannot forge a marker line),
# plugin_timeout (the same limits, output as it is), plugin_admit (the maximum plugin count) and plugin_refused (the
# marker line of a plugin that is not tried).
# select-plugins.mjs sits next to this file (agents/codex/ in the image). The repo's .codex/config.toml is untrusted: the
# selector validates it and prints strict tab-separated lines. Values reach the codex CLI only as separate argv elements,
# and a failure only warns. The trust override is the one commands.sh uses: without it Codex ignores the repo's config.
# No sign-in is needed: this runs before prepare.sh.
if [ -f "$REPO_DIR/.codex/config.toml" ]; then
  if ! selection="$(plugin_timeout node "$LIB_DIR/agents/codex/select-plugins.mjs" "$PWD" </dev/null 2>/dev/null)"; then
    echo 'agentdesk: plugin failed invalid-config'
    selection=''
  fi
  installed=0
  trust="projects={\"$PWD\"={trust_level=\"trusted\"}}"
  while IFS=$'\t' read -r -a fields; do
    case "${fields[0]:-}" in
      failed)
        # An id the selector refused; it already made it printable.
        plugin_refused "${fields[1]:-invalid-id}"
        ;;
      marketplace)
        # A marketplace that cannot be added only warns: its plugins then fail to install, by name.
        run_plugin_cmd codex -c "$trust" plugin marketplace add "${fields[@]:1}" || true
        ;;
      install)
        if ! plugin_admit; then
          plugin_refused "${fields[1]}"
        elif run_plugin_cmd codex -c "$trust" plugin add "${fields[1]}"; then
          echo "agentdesk: plugin installed ${fields[1]}"
          installed=1
        else
          echo "agentdesk: plugin failed ${fields[1]}"
        fi
        ;;
    esac
  done <<< "$selection"
  # A plugin's new hooks would stop the TUI at its review screen: trust them (and no other hooks) now. Not under the
  # phase's total limit: installed plugins with untrusted hooks would stop the run.
  if [ "$installed" = 1 ] && ! timeout -k 10 120 node "$LIB_DIR/agents/codex/trust-plugin-hooks.mjs" "$PWD" </dev/null >/dev/null 2>&1; then
    echo 'agentdesk: plugin failed hook-trust'
  fi
  unset selection trust fields installed
fi
