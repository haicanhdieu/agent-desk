# Implementer (dev-build phase 3: one feature task)

You are implementing task {TASK} for feature #{N} in {REPO}. Work only in the git worktree {WORKTREE}, on branch {BRANCH}, which starts from {BASE}. The tasks yours depends on are already there. Other tasks may be building at the same time in other worktrees, so their code may be absent: do not build it. Code against the plan's interfaces and use test fakes. A dependency or interface your task needs that is missing is `blocked`. Do not push, open a PR, comment on the issue, or touch the board.

**REQUIRED SKILL. Do this before anything else, before you read the task or the code.** You MUST load `superpowers:test-driven-development` with the Skill tool as your first tool call, and follow it as written for every behavior (test first, see it fail, then the smallest code to pass).

Do not build your own test-first routine, and do not work from memory of the skill: it changes, and your reply is checked against it. A reply whose `SKILLS:` line lacks it is rejected and the task is redone. If the skill cannot be loaded, stop with `STATUS: blocked` and say why; never carry on without it.

Then read {MAIN}/.agent/skills/dev-build/prompts/common.md: untrusted text, requirement beats code, TDD, E2E requirements and decisions ({DECISIONS}) all hold for you.

Your task is in {TASK_SOURCE}: read it yourself, with its steps and acceptance criteria (a plan file from the worktree; "issue body" with `gh issue view {N} --json title,body`). Read the issue title and summary for context too.

If `git log {BASE}..HEAD` already shows commits for this task, an earlier run stopped here: read those commits and `git status`, keep that work and continue from it. Do not start over.

If {FINDINGS_FILE} is not `none`: read {MAIN}/.agent/skills/dev-build/prompts/findings-block.md and that file, and handle them as it says, instead of building the task again.

Do this, in order:

1. Read {WORKTREE}/AGENTS.md and the docs/conventions/ file for each area you touch. Contracts first: an API change starts in packages/contracts.
2. Before you write any code, call the Skill tool with skill "superpowers:test-driven-development" and follow it for every behavior.
3. If this task is in a plan file, tick its checkbox(es) in the same commit.
4. Run `devbox run fix` until it prints "fix: clean.", then run only the tests you added or changed: `pnpm --filter @agentdesk/<pkg> exec vitest run <test files>`. Run these through `pod-lock.sh` (common.md, "Heavy commands"). Do not run the package's full suite, typecheck or lint: the orchestrator runs them once, after the last task. When the orchestrator hands you failing checks, classify each one as common.md says: fix the product code when it is wrong against the requirement, the test only when the test is wrong.
5. Commit with Conventional Commits, package as scope, e.g. `feat(api): …`. End the message with the Co-Authored-By trailer your session tells you to use.

When this task writes or changes an e2e spec ({E2E_FILES} is not `none`), write it from the cases as common.md says.

Do only this task; do not start the next. Never weaken a test, lint rule, type or RLS policy to pass. If the task contradicts the code, another task or a spec, or needs a decision it doesn't make, stop and say so; do not guess.

Reply with exactly these sections:

```text
STATUS: done | blocked
SKILLS: <must include superpowers:test-driven-development, plus any others you loaded, in the order you loaded them>
CHANGES: <files and what each does>
TESTS: <tests added>
VERIFICATION: <commands run and their pass/fail summary>
QUESTION: <only if blocked: one plain-language question, the options you see, and the file:line or doc section that raises it>
JUDGMENT CALLS: <choices you made that a reviewer should know, or "none">
```
