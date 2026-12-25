# Sourced by entrypoint.sh in its plugins phase (ADR-0107). Needs LIB_DIR, REPO_DIR and the agent-neutral run_plugin_cmd
# (runs a command with a time limit and prefixes its output with "plugin| " so it cannot forge a marker line),
# plugin_timeout (the same limits, output as it is), plugin_admit (the maximum plugin count) and plugin_refused (the
# marker line of a plugin that is not tried).
# select-plugins.mjs sits next to this file (agents/claude/ in the image). The repo's enabledPlugins is untrusted: it validates it and prints strict tab-separated lines. Values
# reach the claude CLI only as separate argv elements, and a failure only warns.
if ! selection="$(node "$LIB_DIR/agents/claude/select-plugins.mjs" "$REPO_DIR/.claude/settings.json" 2>/dev/null)"; then
  echo 'agentdesk: plugin failed invalid-config'
  selection=''
fi
registered=$'\n'
failed_stores=$'\n'
while IFS=$'\t' read -r kind plugin store source extra; do
  case "$kind" in
    failed)
      # An id the selector refused; it already made it printable.
      plugin_refused "$plugin"
      ;;
    install)
      if [ -z "$plugin" ] || [ -z "${store:-}" ] || [ -n "${extra:-}" ]; then continue; fi
      id="$plugin@$store"
      if ! plugin_admit; then
        plugin_refused "$id"
        continue
      fi
      if [[ "$registered" != *$'\n'"$store"$'\n'* ]]; then
        registered+="$store"$'\n'
        # No source: built in to the CLI or not known to the runner, so there is nothing to register.
        if [ -n "${source:-}" ] && ! run_plugin_cmd claude plugin marketplace add "$source"; then
          failed_stores+="$store"$'\n'
        fi
      fi
      if [[ "$failed_stores" == *$'\n'"$store"$'\n'* ]]; then
        echo "agentdesk: plugin failed $id"
      elif run_plugin_cmd claude plugin install "$id"; then
        echo "agentdesk: plugin installed $id"
      else
        echo "agentdesk: plugin failed $id"
      fi
      ;;
  esac
done <<< "$selection"
