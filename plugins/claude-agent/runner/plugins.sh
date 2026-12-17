# Sourced by entrypoint.sh in its plugins phase (ADR-0107). Needs LIB_DIR, REPO_DIR and the agent-neutral run_plugin_cmd
# (runs a command with a time limit and prefixes its output with "plugin| " so it cannot forge a marker line).
# The repo's enabledPlugins is untrusted: select-plugins.mjs validates it and prints strict tab-separated lines. Values
# reach the claude CLI only as separate argv elements, and a failure only warns.
selection="$(node "$LIB_DIR/select-plugins.mjs" "$REPO_DIR/.claude/settings.json" 2>/dev/null || true)"
registered=$'\n'
failed_stores=$'\n'
while IFS=$'\t' read -r kind plugin store source extra; do
  case "$kind" in
    skip)
      if [ -n "$plugin" ] && [ -z "${store:-}" ]; then
        echo "agentdesk: plugin skipped $plugin (store not approved)"
      fi
      ;;
    install)
      if [ -z "$plugin" ] || [ -z "${store:-}" ] || [ -z "${source:-}" ] || [ -n "${extra:-}" ]; then continue; fi
      id="$plugin@$store"
      if [[ "$registered" != *$'\n'"$store"$'\n'* ]]; then
        registered+="$store"$'\n'
        # A store built in to the CLI (source "builtin", e.g. anthropic-plugin-directory) has nothing to register.
        if [ "$source" != 'builtin' ] && ! run_plugin_cmd claude plugin marketplace add "$source"; then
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
