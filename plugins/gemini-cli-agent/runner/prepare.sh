# Sourced by entrypoint.sh before the session starts; its output is discarded (no credential text can reach the log).
# Variables are set, never unset: a repository's .env can fill a name that does not exist.

# The run's own CLI session: a new random id on a start, the saved one on a resume (spike.json: resume).
session_id_file="$HOME/.agentdesk/agent-session-id"
if [ "${RUN_MODE:-}" = resume ]; then
  session_id=''
  { IFS= read -r session_id < "$session_id_file"; } 2> /dev/null || true
  if [[ ! "$session_id" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then
    echo 'agentdesk: resume failed (no saved session)' >&4
    exit 79
  fi
  # The CLI sends the -i prompt of a resume without waiting for the saved history to load (spike.json:
  # resume.observed). The before-agent hook sees this file, removes it and waits once.
  : > "$RUN_DIR/gemini-resume-wait"
else
  session_id="$(node -e 'process.stdout.write(require("node:crypto").randomUUID())')"
  mkdir -p "$HOME/.agentdesk"
  printf '%s' "$session_id" > "$session_id_file"
fi
export AGENTDESK_AGENT_SESSION_ID="$session_id"

# A trusted folder lets the repository's .gemini/settings.json switch our hooks off by name (spike.json:
# systemSettings). No folder is trusted when the CLI reads its settings, on a start and on a resume. An empty
# GEMINI_CLI_HOME keeps a project variable from moving ~/.gemini.
export GEMINI_CLI_HOME=''
export GEMINI_CLI_TRUST_WORKSPACE=false
rm -rf -- "$HOME/.gemini/trustedFolders.json"

# One root-owned settings file per sign-in choice (managed-config*.json; the CLI ignores a file root does not own).
export GOOGLE_GENAI_USE_VERTEXAI=false GOOGLE_GENAI_USE_GCA=false
case "${AGENTDESK_GEMINI_SIGN_IN:-}" in
  vertex)
    export GEMINI_CLI_SYSTEM_SETTINGS_PATH=/etc/gemini-cli/settings.vertex.json
    export GOOGLE_GENAI_USE_VERTEXAI=true
    ;;
  file)
    export GEMINI_CLI_SYSTEM_SETTINGS_PATH=/etc/gemini-cli/settings.file.json
    export GOOGLE_GENAI_USE_GCA=true
    ;;
  *) export GEMINI_CLI_SYSTEM_SETTINGS_PATH=/etc/gemini-cli/settings.json ;;
esac
export GOOGLE_GEMINI_BASE_URL=https://generativelanguage.googleapis.com
export GOOGLE_VERTEX_BASE_URL=''
export CODE_ASSIST_ENDPOINT=https://cloudcode-pa.googleapis.com
export GOOGLE_CLOUD_ACCESS_TOKEN=''
export GEMINI_API_KEY_AUTH_MECHANISM=x-goog-api-key
export GEMINI_CLI_CUSTOM_HEADERS=''

# The sign-in file. One behind the credential broker holds a placeholder of this pod's own, so it is written on every
# start; any other only on the first start or a changed version, so a token the CLI refreshed on the volume is kept.
if [ -n "${AGENT_CREDENTIAL_FILE-}" ]; then
  if [[ "$AGENT_CREDENTIAL_FILE" == *agentdesk-placeholder-* ]] || credential_version_changed; then
    mkdir -p "$HOME/.gemini"
    chmod 0700 "$HOME/.gemini"
    write_credential_file "$HOME/.gemini/oauth_creds.json"
  fi
fi
