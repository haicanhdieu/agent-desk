# Sourced by entrypoint.sh before the session starts; its output is discarded (no credential text can reach the log).

# The run's own CLI session: a new random id on a start, the saved one on a resume (spike.json: resume).
session_id_file="$HOME/.agentdesk/agent-session-id"
if [ "${RUN_MODE:-}" = resume ]; then
  session_id=''
  { IFS= read -r session_id < "$session_id_file"; } 2> /dev/null || true
  if [[ ! "$session_id" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then
    echo 'agentdesk: resume failed (no saved session)' >&4
    exit 79
  fi
else
  session_id="$(node -e 'process.stdout.write(require("node:crypto").randomUUID())')"
  mkdir -p "$HOME/.agentdesk"
  printf '%s' "$session_id" > "$session_id_file"
fi
export AGENTDESK_AGENT_SESSION_ID="$session_id"

# Only what this block exports reaches the CLI: a project variable of one of these names is dropped or overwritten. The
# provider's key is the own provider's credential (COPILOT_PROVIDER_API_KEY); a GitHub token is COPILOT_GITHUB_TOKEN.
# A project's GH_HOST stays for gh; COPILOT_GH_HOST keeps the CLI on github.com.
for name in "${!COPILOT_PROVIDER_@}"; do
  if [ "$name" != COPILOT_PROVIDER_API_KEY ] || [ -z "${AGENTDESK_COPILOT_BASE_URL:-}" ]; then unset "$name"; fi
done
unset COPILOT_PROVIDERS_CONFIG COPILOT_OFFLINE COPILOT_API_URL GITHUB_COPILOT_GITHUB_TOKEN \
  COPILOT_ENABLE_INTERRUPTED_SESSION_RESTORE COPILOT_HOME
export COPILOT_GH_HOST=github.com
# No telemetry from a run pod, with either choice; a project cannot turn it back on.
export COPILOT_TELEMETRY_DISABLED=true
if [ -n "${AGENTDESK_COPILOT_BASE_URL:-}" ]; then
  export COPILOT_PROVIDER_BASE_URL="$AGENTDESK_COPILOT_BASE_URL"
  export COPILOT_PROVIDER_TYPE=openai COPILOT_PROVIDER_WIRE_API=completions COPILOT_PROVIDER_TRANSPORT=http
  # Offline, so it never signs in to GitHub.
  export COPILOT_OFFLINE=true
fi

# Two files of the CLI, on every start and resume; their other keys are kept, and a file that holds no JSON object is
# replaced (whole-line // comments, which are never inside a JSON string, are skipped).
# settings.json: session sync off, also for the sessions the CLI starts without our flag.
# config.json: the repository folder, and nothing else, is trusted, or the CLI stops at "Confirm folder trust", which
# --allow-all does not answer (spike.json: folderTrust). Trust loads the repository's own hooks, skills and MCP servers.
# The folder is passed as an argument, never put into the script.
node -e '
  const fs = require("node:fs");
  const [dir, repo] = process.argv.slice(1);
  const update = (name, keys) => {
    const file = `${dir}/${name}`;
    let json = {};
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\s*\/\/.*$/gm, ""));
      if (typeof saved === "object" && saved !== null && !Array.isArray(saved)) json = saved;
    } catch {
      // missing or unreadable: replaced
    }
    fs.writeFileSync(`${file}.agentdesk`, JSON.stringify({ ...json, ...keys }), { mode: 0o600 });
    fs.renameSync(`${file}.agentdesk`, file);
  };
  fs.mkdirSync(dir, { recursive: true });
  update("settings.json", { remoteExport: false, remoteSessions: false });
  update("config.json", { trustedFolders: [repo] });
' "$HOME/.copilot" "$REPO_DIR"
