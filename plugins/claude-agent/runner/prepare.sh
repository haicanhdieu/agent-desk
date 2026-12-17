# Sourced by entrypoint.sh before the session starts; its output is discarded (no credential text can reach the log).
# Skip Claude Code's first-run onboarding and folder-trust prompts. (`claude plugin ...` with stdin closed needs no
# further pre-accept keys on the pinned version; see ADR 0107.)
# A custom ANTHROPIC_API_KEY makes the TUI ask "use this API key?" on every new pod (it blocks the run, and no hook
# fires for it). Claude remembers its answer as the key's last 20 characters in customApiKeyResponses.approved, so that
# suffix is pre-approved here. Only a key made of the characters real keys use is accepted, so nothing odd reaches the JSON.
# User-level Claude settings (skip the dangerous-mode prompt): settings.json sits next to this file (agents/claude/ in the
# image). Its keys are added to $HOME/.claude/settings.json when missing, never overwritten: the plugins phase (or a
# resume run) may have written that file already. A file that is not JSON is left alone.
mkdir -p "$HOME/.claude"
node -e '
  const fs = require("node:fs");
  const [src, dest] = process.argv.slice(1);
  const base = JSON.parse(fs.readFileSync(src, "utf8"));
  let current = {};
  if (fs.existsSync(dest)) current = JSON.parse(fs.readFileSync(dest, "utf8"));
  if (typeof current !== "object" || current === null || Array.isArray(current)) process.exit(0);
  fs.writeFileSync(dest, JSON.stringify({ ...base, ...current }));
' "$(dirname -- "${BASH_SOURCE[0]}")/settings.json" "$HOME/.claude/settings.json" || true
api_key_approved=''
api_key_suffix=''
api_key="${ANTHROPIC_API_KEY:-}"
if [ -n "$api_key" ] && [[ "$api_key" =~ ^[A-Za-z0-9_-]+$ ]]; then
  api_key_suffix="${api_key: -20}"
  api_key_approved=", \"customApiKeyResponses\": {\"approved\": [\"$api_key_suffix\"], \"rejected\": []}"
fi
unset api_key
# A resume run keeps the file Claude saved on the volume (its own state and conversation settings); only a fresh start writes it.
# If the key changed since that file was saved, only the key's approved suffix is added to it.
if [ "${RUN_MODE:-}" != resume ]; then
  cat > "$HOME/.claude.json" <<JSON
{"hasCompletedOnboarding": true, "projects": {"$REPO_DIR": {"hasTrustDialogAccepted": true}}$api_key_approved}
JSON
elif [ -n "$api_key_suffix" ] && [ -f "$HOME/.claude.json" ]; then
  node -e '
    const fs = require("node:fs");
    const [file, suffix] = process.argv.slice(1);
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    const answers = json.customApiKeyResponses ?? { approved: [], rejected: [] };
    const approved = Array.isArray(answers.approved) ? answers.approved : [];
    if (!approved.includes(suffix)) {
      json.customApiKeyResponses = { ...answers, approved: [...approved, suffix] };
      fs.writeFileSync(file, JSON.stringify(json));
    }
  ' "$HOME/.claude.json" "$api_key_suffix" || true
fi
