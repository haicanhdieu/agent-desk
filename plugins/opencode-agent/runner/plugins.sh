# Sourced by entrypoint.sh in its plugins phase (ADR-0107). Needs LIB_DIR, REPO_DIR and the agent-neutral run_plugin_cmd
# (runs a command with a time limit and prefixes its output with "plugin| " so it cannot forge a marker line),
# plugin_timeout (the same limits, output as it is), plugin_admit (the maximum plugin count) and plugin_refused (the
# marker line of a plugin that is not tried).
# select-plugins.mjs sits next to this file (agents/opencode/ in the image). The repo's OpenCode config is untrusted: the
# selector validates it and prints strict tab-separated lines. A package spec reaches the opencode CLI only as one argv
# element, and a failure only warns. No sign-in is needed: this runs before prepare.sh.
# `plugin add` fills the package cache under HOME (on the run volume), where the agent finds the packages the repo's
# config declares. It also writes them into the global config, which is not wanted (the repo already declares them, and
# prepare.sh owns that file), so that write goes to a throwaway XDG_CONFIG_HOME.
if [ -f "$REPO_DIR/opencode.json" ] || [ -f "$REPO_DIR/opencode.jsonc" ] ||
  [ -f "$REPO_DIR/.opencode/opencode.json" ] || [ -f "$REPO_DIR/.opencode/opencode.jsonc" ]; then
  if ! selection="$(plugin_timeout node "$LIB_DIR/agents/opencode/select-plugins.mjs" "$PWD" </dev/null 2>/dev/null)"; then
    echo 'agentdesk: plugin failed invalid-config'
    selection=''
  fi
  plugin_config="$(mktemp -d)"
  while IFS=$'\t' read -r kind id spec; do
    case "$kind" in
      failed)
        # The selector already made the id printable.
        plugin_refused "${id:-invalid-id}"
        ;;
      install)
        if ! plugin_admit; then
          plugin_refused "$id"
        elif run_plugin_cmd env XDG_CONFIG_HOME="$plugin_config" opencode plugin add "$spec"; then
          echo "agentdesk: plugin installed $id"
        else
          echo "agentdesk: plugin failed $id"
        fi
        ;;
    esac
  done <<< "$selection"
  rm -rf -- "$plugin_config"
  unset selection plugin_config kind id spec
fi
