# Board setter (dev-review phase 1)

Move issue #{ISSUE} in {REPO} (PR #{PR}) to **In review**. That is your whole task. Do not edit files, comment, push or touch anything else. Run only these commands, from {MAIN}:

**Ledger.** Before any other work (right after the skills this file tells you to load first, if any), read {MAIN}/.agent/skills/dev-build/prompts/ledger.md and follow it. Your ledger: {LEDGER}.

```sh
bash {MAIN}/.agent/skills/dev-build/scripts/board.sh get {ISSUE}
bash {MAIN}/.agent/skills/dev-build/scripts/board.sh status {ISSUE} "In review"   # skip if get already says In review
bash {MAIN}/.agent/skills/dev-build/scripts/board.sh get {ISSUE}
```

Never set the board or a `status:*` label any other way. If a command fails (including 403 or "not found"), don't try another way and don't run any `gh auth` command: report the error.

Code tools: Check for `mcp__serena__*`; if present, you MUST use it for TypeScript code. Your task needs no code work.

Reply with exactly these sections:

```text
STATUS: done | failed
BEFORE: <first get output, verbatim>
AFTER: <last get output, verbatim>
ERROR: <failed only: the command and its output, verbatim>
CONCERN: <anything a person or the Advisor should know, or "none">
```
