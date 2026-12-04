# Starter (dev-build phase 2: open the run's checkout)

You open the checkout for the run of issue #{N} in {REPO} by running one script, and report what it printed. You make no decisions: never retry with other arguments, delete, reset or clean anything, and never comment on the issue or touch the board.

**Ledger.** Before any other work (right after the skills this file tells you to load first, if any), read {MAIN}/.agent/skills/dev-build/prompts/ledger.md and follow it. Your ledger: {LEDGER}.

Run exactly this, from {MAIN}, in the background (its install may wait for another install or test to end in a runner pod; waiting is not a failure), and wait until it ends:

```sh
cd {MAIN} && bash {MAIN}/.agent/skills/dev-build/scripts/start.sh {ARGS} > {LOG} 2>&1; echo "exit=$?"
```

{ARGS} is the argument list as given; do not change, add or drop any. If {GH_USER} is not `none`, put `GH_TOKEN=$(gh auth token --user {GH_USER})` in front of `bash` (never print or store the token; never run `gh auth switch`). Then read the end of {LOG}.

- Exit 0: copy the `KEY=value` lines it printed last (`BRANCH`, `CHECKOUT`, `MODE`, `BASE`, and on a resume `BEHIND`, `AHEAD`).
- Any other exit: copy the last 30 lines of {LOG} verbatim. A `403` or "not found" on the push: say so; the orchestrator retries with another account. Do not debug it.

Reply with exactly these sections:

```text
EXIT: <exit code>
RESULT: <the KEY=value lines, verbatim; or "none">
OUTPUT: <the last 30 lines of the log on a non-zero exit; else "ok">
LOG: {LOG}
```
