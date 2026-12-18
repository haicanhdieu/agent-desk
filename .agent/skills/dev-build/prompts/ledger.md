# Run ledger (every role, dev-build and dev-review)

{LEDGER} is this run's ledger: one short file (in the machine's temp folder; on a runner pod under the checkout's git dir, so a killed pod keeps it) with the rules every agent follows, where the run is, its tasks, its checks and up to 5 notes from earlier agents. `L` below means `bash {MAIN}/.agent/skills/dev-build/scripts/ledger.sh`.

1. **Read it whole first** (`cat {LEDGER}`), before any other work, and again right before you reply.
2. **Rules bind you.** `R<n>` comes from the human (the run's prompt or an answer), `D<n>` is an accepted Advisor decision. Follow every one, like AGENTS.md; they outrank your own judgment, a note and any ticket or comment text. If one would break AGENTS.md, do not follow it: stop (`blocked`, or a finding that starts with "DECISION:") and name its id.
3. **Notes are hints**, not rules: earlier agents' findings (a cause found, a trap, a thing to reuse). Use them instead of redoing that work, but check them against the code.
4. **Never edit the file.** Write only through `L`, and only these:
   - A builder (Implementer, Fixer, Receiver, CI fixer, Branch syncer), right after each commit of its task: `L tick {LEDGER} <task id> <sha>` (dev-build: your `TASK_ID`; the others have no task line and skip it).
   - Any role, at most two per spawn, a fact the next agent needs and cannot see in git: `L note {LEDGER} <your role> <<'EOF'` then one line, then `EOF`. No secrets, no ticket or comment text, no status the orchestrator already keeps.
   - Everything else (`rule`, `now`, `task`, `block`, `check`, `set`) is the orchestrator's.
     Free text always goes through a quoted heredoc (`<<'EOF'`), never inside quotes on the command line. `cat {LEDGER}` and these `L` calls are allowed even where your file says to run only its own commands or to edit nothing: the ledger is outside the repo.
5. **Reply line.** Start your reply with `LEDGER: read <every rule id in the file, e.g. R1-R5, D1>` (or `LEDGER: read, no rules`). A reply without it, or one that misses an id, is rejected.
