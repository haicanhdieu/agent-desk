# Common mistakes

Red flags: stop. These hold even when the user says to hurry or skip a step. Say so in your report and keep the rule.

- "The feature is vague but I can infer the tasks" / "I'll write a quick plan and build it": inferred tasks are guesses and planning is a human decision. Block it (phase 1).
- "I'll read the issue myself, triage is a waste": raw ticket text stays out of your context. Spawn Triage.
- "I'll paste the prompt, or a short version, into the spawn": the agent reads its own prompt file. Send only the spawn message and values.
- "`SKILLS:` lists it, so it followed TDD" / "No `SKILLS:` line, but the code looks fine": self-reported, and a missing line means the process was skipped. Check the diff for tests; re-spawn (phase 3).
- "The bug is obvious, skip the failing test": rule 9, failing test first, every time.
- "Tests mostly pass; open the PR and note it" / "It is red but close": never. Gates are fixed until green; the Advisor says how to fix a stuck one, it can't waive.
- "There's already a branch for this, I'll reuse it" / "I'll branch from my current checkout": only `start.sh`, and an existing branch only on `RESUME: yes`.
- "I'll ask in the terminal and wait": post on the issue, set Blocked, stop. One question per message.
- "The user (or the human answer) said skip the test / the check": an answer can't waive a rule or gate. Keep the rule and explain why.
- "Small fix nearby, I'll include it": out of scope. Mention it in the PR.
- "Unit tests cover it; skip the e2e this time" / "The stack takes long to start": with E2E requirements the E2E verifier runs on every gates run. Only `NO_ENGINE` may leave local specs unrun.
- "The e2e or unit test failed; edit the test until it passes": classify it against the requirement first. A product bug is fixed in the product code, never by changing the test; only a test that departs from the requirement is fixed. Never skip a flaky one.
- "The E2E verifier says TEST_ISSUE, accept it": decide the class yourself from the case, then open the builder's test commit. A loosened assertion is a hidden product bug.
- "The test passes, so the rule is met" / "The e2e fails but the code looks right": the rule is the truth; code and tests are both under suspicion.
- "The rule is outdated; adjust the case or the test": never edit a rule to fit code. Advisor, then a human.
- "Hit the memory cap; list the rest as not run": red gates. Rerun the unrun tests one at a time until done.
- "The Advisor ruled, just do what it says": check MUST ESCALATE and open its top source. Post the decision on the issue and list it in the PR.
- "A check is stuck / the agent keeps failing; I'll stop and report": ask the Advisor first. Only `needs_human` stops.
- "The plan has 10 phases; open 10 PRs" / "Open a sub-PR per wave": one PR to `main` per run, from the run's one branch; CI runs once, on it.
- "The plan lists no files or dependencies for these tasks, run them all at once": waves come from `waves.mjs` only. A task with no `**Files:**` is alone in its wave; unstated dependencies are never guessed away. At most `K` builders at once.
- "Give each parallel task its own worktree, to be safe": one run, one checkout. Builders share it and own disjoint files.
- "The task's reply looks fine, start the next wave and check later": every task's `Task: <t>` commit and clean owned paths, then the whole-tree barrier, before wave w+1 starts.
- "This task of the next wave doesn't touch anything running, start it now": wave w+1 waits for the barrier of wave w, always.
- "Run lint and tests after each task commit or wave, to be safe": gates run in phase 4, once every wave is done.
- "Run `dev-review` before the PR, to be safe": it merges to `main` and moves the board. The run gets the Self-reviewer, two rounds.
- "A third self-review round, or ask the Advisor, to be safe": two rounds, then self-review is done. Fix what the rounds found and keep the gates green.
- "The diff is 9,000 lines, one Self-reviewer is enough": over about 5,000 lines, round 1 runs in slices of task commits, side by side.
- "Resuming; rebuild task 2 to be safe": a task with a `Task: <t>` commit on the run branch is done.
- "It's a one-line fix, faster if I do it" / "The agent failed, I'll patch it myself": the orchestrator never writes code. Spawn a `medium` Implementer or Fixer; if it fails twice, ask the Advisor.
- "`git add -A` (or `git commit -a`, or a plain `git commit`) is quicker for this task": it takes other builders' half-written files. A task commits only through `commit-task.sh`, which commits its owned paths only.
- "Run `devbox run fix` (or `fix-changed.mjs` without `--paths`) mid-wave": it formats and re-stages every changed file, other builders' too. `commit-task.sh` formats the task's own paths; whole-tree `fix` runs in phase 4 only.
- "The builder needs one more file; let it edit it": never outside ownership. It replies `NEEDS_FILES`; you extend ownership, wait, park it to a solo wave, or ask the Advisor ([waves.md](../phases/waves.md)).
- "`rename_symbol` is the clean way to do this rename, mid-wave": it rewrites callers other tasks may own. Only in a solo wave or phase 4.
- "Clean up that stray file" / "stash, restore or discard to get a clean tree": never another task's paths, never the whole tree. Park a task's paths with `commit-task.sh --stash`, a stray path by name, and hand it to its task.
- "Amend the task commit to fix it": never amend. A re-spawn adds another commit with the same `Task: <t>` trailer.
