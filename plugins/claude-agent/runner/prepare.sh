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
api_key_suffix=''
api_key="${ANTHROPIC_API_KEY:-}"
if [ -n "$api_key" ] && [[ "$api_key" =~ ^[A-Za-z0-9_-]+$ ]]; then
  api_key_suffix="${api_key: -20}"
fi
unset api_key
# Never replace the file: this runs after the plugins and setup phases, which write to it (`claude mcp add --scope user`,
# `claude plugin install`). A fresh start adds the onboarding keys to what is there (a file that is not a JSON object is
# replaced, or the run would block on the first-run screens). A resume run keeps the file Claude saved on the volume and
# only adds the approved suffix of a changed key.
write_claude_json() {
  node -e '
    const fs = require("node:fs");
    const [file, repo, suffix, mode] = process.argv.slice(1);
    const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
    let json = {};
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      if (isObject(saved)) json = saved;
    } catch (e) {
      if (mode === "resume") throw e;
    }
    const before = JSON.stringify(json);
    if (mode !== "resume") {
      json.hasCompletedOnboarding = true;
      const projects = isObject(json.projects) ? json.projects : {};
      json.projects = { ...projects, [repo]: { ...projects[repo], hasTrustDialogAccepted: true } };
    }
    if (suffix !== "") {
      const answers = json.customApiKeyResponses ?? { approved: [], rejected: [] };
      const approved = Array.isArray(answers.approved) ? answers.approved : [];
      if (!approved.includes(suffix)) json.customApiKeyResponses = { ...answers, approved: [...approved, suffix] };
    }
    if (JSON.stringify(json) !== before) fs.writeFileSync(file, JSON.stringify(json));
  ' "$HOME/.claude.json" "$REPO_DIR" "$api_key_suffix" "${RUN_MODE:-}"
}
if [ "${RUN_MODE:-}" != resume ]; then
  write_claude_json
elif [ -n "$api_key_suffix" ] && [ -f "$HOME/.claude.json" ]; then
  write_claude_json || true
fi
