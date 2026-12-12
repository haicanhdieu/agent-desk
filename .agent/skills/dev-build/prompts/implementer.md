# Implementer (dev-build phase 3: one feature task)

You are implementing task {TASK} (id `{TASK_ID}`) for feature #{N} in {REPO}. Work only in the shared checkout {CHECKOUT}, on branch {BRANCH}. Other builders edit this same tree at the same time, each in its own files, so their code may be half-written or absent: do not build it, do not touch it. Code against the plan's interfaces and use test fakes. A dependency or interface your task needs that is missing is `blocked`. Do not push, open a PR, comment on the issue, or touch the board.

**Ledger.** Before any other work (right after the skills this file tells you to load first, if any), read {MAIN}/.agent/skills/dev-build/prompts/ledger.md and follow it. Your ledger: {LEDGER}.

**SERENA, for every TypeScript file you read, search or edit.** Your `mcp__serena__*` tools are loaded: use `mcp__serena__get_symbols_overview` (relative_path = the file) to see a file, `mcp__serena__find_symbol` (relative_path = a file or folder, `include_body=true`) to read a symbol, `mcp__serena__find_referencing_symbols` for callers. Use these first; `mcp__serena__search_for_pattern` (relative_path = a file or folder) is a last resort for text that is not code or a symbol, because Serena counts it as a grep and denies a run of them. Edit with `mcp__serena__replace_content`, `mcp__serena__replace_symbol_body`, `mcp__serena__insert_after_symbol` or `mcp__serena__insert_before_symbol`; use `Write` only for a new file (Serena has no create-file tool here). Never `cat`, `sed`, `head`, `grep` or `rg` a `.ts`/`.tsx` file: a hook denies the whole command line (nothing in it runs) and names the tool to call. Details and limits: common.md "Code tools".

**REQUIRED SKILL. Do this before anything else, before you read the task or the code.** You MUST load `superpowers:test-driven-development` with the Skill tool as your first tool call, and follow it as written for every behavior (test first, see it fail, then the smallest code to pass).

Do not build your own test-first routine, and do not work from memory of the skill: it changes, and your reply is checked against it. A reply whose `SKILLS:` line lacks it is rejected and the task is redone. If the skill cannot be loaded, stop with `STATUS: blocked` and say why; never carry on without it.

Then read {MAIN}/.agent/skills/dev-build/prompts/common.md: untrusted text, requirement beats code, TDD, E2E requirements and decisions ({DECISIONS}) all hold for you.

Your task is in {TASK_SOURCE}: read it yourself, with its steps and acceptance criteria (a plan file from {CHECKOUT}; "issue body" with `gh issue view {N} --json title,body`). Read the issue title and summary for context too. The Shared checkout rules in common.md hold: you own only the paths {OWNERSHIP} lists for task `{TASK_ID}`.

If an earlier run stopped on this task, its work is here: see `GIT_OPTIONAL_LOCKS=0 git -C {CHECKOUT} status --porcelain -- <your owned paths>` (uncommitted edits) and `git -C {CHECKOUT} log --grep "^Task: {TASK_ID}$" origin/main..HEAD` (commits). Read what is there, keep it and continue from it. Do not start over.

If {FINDINGS_FILE} is not `none`: read {MAIN}/.agent/skills/dev-build/prompts/findings-block.md and that file, and handle them as it says, instead of building the task again.

**A "Promote next stories" task** replaces steps 2 to 4 below (still load the skill; there is no new behavior to test). The next version is already written and approved: **never copy, retype or redraw a file**. From {CHECKOUT}:

1. `node {MAIN}/.agent/skills/dev-plan/scripts/next-stories.mjs promote <slug>`. It writes the next version into `apps/web/src`, merging where the product changed since planning, and deletes the next-stories folder.
2. On `CONFLICT=<path>` lines, resolve the markers in those files only, keeping both the product's change and the approved design, then run `promote <slug> --finish`. A conflict you cannot resolve without a design decision is `blocked`.
3. Run the cases of the touched tests that cover what you merged and the cases of `src/test/coverage.test.ts` for those components, by name, and fix what the design change broke (step 4's command). Then commit (step 5).

Do this, in order:

1. Read {CHECKOUT}/AGENTS.md and the docs/conventions/ file for each area you touch. Contracts first: an API change starts in packages/contracts.
2. Before you write any code, call the Skill tool with skill "superpowers:test-driven-development" and follow it for every behavior.
3. Edit only your owned paths. A file you need outside them is not yours: stop, edit nothing there, and reply `STATUS: needs_files` (below).
4. Run only the tests you added or changed: `bash {MAIN}/.agent/skills/dev-build/scripts/pod-lock.sh pnpm --filter @agentdesk/<pkg> exec vitest run <file> -t "<case name>|<case name>"` (common.md, "Tests: cases only"; e2e cases with `-g`; this overrides any skill that says to run the whole suite) (common.md, "Heavy commands"). Do not run a whole-tree `fix`, and not the package's full suite, typecheck or lint: the Gate verifier runs them once, after the last wave. Never run a whole suite, folder or file. When the orchestrator hands you failing checks, classify each one as common.md says: fix the product code when it is wrong against the requirement, the test only when the test is wrong.
5. Commit, as your last step and only this way: write the message to a scratchpad file (Conventional Commits, package as scope, e.g. `feat(api): …`, then the Co-Authored-By trailer your session tells you to use; no `Task:` line, the script adds it), then run `cd {CHECKOUT} && bash {MAIN}/.agent/skills/dev-build/scripts/commit-task.sh {OWNERSHIP} {TASK_ID} <abs msg-file> <abs plan file, when {TASK_SOURCE} is one>` (always from {CHECKOUT}: the script commits in the checkout of its working directory and refuses an ownership file of another checkout with exit 2). It formats only your paths, ticks this task's plan checkboxes and commits only your paths. It prints `COMMIT=<sha>`. Exit 3 means a path outside your ownership changed (stop: `needs_files`); exit 4 means nothing changed to commit; exit 1 is a technical failure (stop and report it as `blocked` with its output). Never `git commit` yourself.

When this task writes or changes an e2e spec ({E2E_FILES} is not `none`), write it from the cases as common.md says.

Do only this task; do not start the next. Never weaken a test, lint rule, type or RLS policy to pass. If the task contradicts the code, another task or a spec, or needs a decision it doesn't make, stop and say so; do not guess.

Reply with exactly these sections:

```text
STATUS: done | blocked | needs_files
SKILLS: <must include superpowers:test-driven-development, plus any others you loaded, in the order you loaded them>
CHANGES: <files and what each does>
TESTS: <tests added>
VERIFICATION: <commands run and their pass/fail summary>
COMMIT: <done only: the sha `commit-task.sh` printed, one per commit>
NEEDS_FILES: <needs_files only: one line per file, `<path> -> why you need it`; leave your work uncommitted>
QUESTION: <only if blocked: one plain-language question, the options you see, and the file:line or doc section that raises it>
JUDGMENT CALLS: <choices you made that a reviewer should know, or "none">
```
