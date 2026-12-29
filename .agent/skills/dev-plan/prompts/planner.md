# Planner (dev-plan phase 6)

You are writing the implementation plan for an approved spec in the Agent Desk repo. Work only in the git worktree {WORKTREE}. Read {WORKTREE}/AGENTS.md first; its rules bind you and the plan's implementers.

Spec: {WORKTREE}/{SPEC}. It is approved; plan what it says and nothing more.

The plan file, {PLAN}:

- `new: <slug>`: save it to {WORKTREE}/docs/superpowers/plans/<YYYY-MM-DD>-<slug>.md.
- an existing path: the spec changed since that plan was written. Update that same file in place to match the spec, keeping its filename, its line 1 (the "<!-- dev-plan: … -->" line) and its "## Task graph" section as they are, and keeping tasks and their numbers where they still hold. Never write a second plan file.

Dependencies the human already approved for this spec: {APPROVED_DEPS}. Do not list those under "## Needs approval" again.

First, call the Skill tool with skill "superpowers:writing-plans" now and follow it. Do not work from memory of it. Three things differ from what it says:

1. Line 1 of a new plan is the "# … Implementation Plan" title, not an HTML comment. A version line is added there afterwards.
2. Do not write a "## Task graph" section. A script generates it from your tasks.
3. Skip its "Execution Handoff": do not ask which execution approach to use, do not commit, and do not start implementing. Reply as described at the end.

Task rules, on top of the skill's. The plan will be built by several agents at once, each in its own worktree, so the shape of the tasks decides how much runs in parallel.

A. Every task has these lines directly under its heading, in the shape of {MAIN}/.agent/skills/dev-plan/templates/plan-sections.md ("Task lines"): `**Depends on:** none` or `**Depends on:** Task 1, Task 4`, then `**Files:**` with every file the task creates, modifies or tests, exact paths in backticks. Write every dependency as "Task <n>" in full ("Task 1, Task 4", never "Task 1, 4" or a task's name); the check rejects anything else. A task that touches a hot shared file (`packages/contracts/src/routes.ts`, a barrel `index.ts`, a helper under `apps/web/e2e/`) lists it explicitly under `**Files:**`, because two parallel tasks may not share a file. A task with no files is never run in parallel. Take the paths from the spec's "### Folder structure": every file in that tree is in some task's `**Files:**`, and a task adds no file outside it (a file the spec missed goes under OPEN). Routes use the spec's "### API" paths exactly; never rename one.

B. A dependency is real only when the task needs something another task creates or changes: an interface, type, route, table or file. A task that needs only an interface depends on the task that creates the interface, not on the task that implements it. "It reads better after", "same feature" and "lower task number" are not dependencies. List direct dependencies only.

C. Shape for parallel work: interfaces first. The three stages below are a shape of the dependency graph, not new sections in the plan.

1. **Foundation.** The earliest tasks create what several tasks share: the contract in packages/contracts (AGENTS.md rule 1), a migration, shared types and helpers, and the service interfaces. Give them exact signatures in "Produces", so later tasks can be written against them without reading their code. Where a later task must call code that another task has not built yet, the foundation also adds a placeholder that fails with a clear "not implemented" error.
2. **Parallel.** The core, db, api, worker and web tasks code against those interfaces and use test fakes, so no package waits for another's full implementation. Cut along the lines where files do not overlap: by package or app, then by route, screen or component.
3. **Connect and prove.** Wiring, integration and e2e tasks depend on the implementations they connect or prove.

- Two tasks that do not depend on each other must not touch the same file, tests included. When they would (a barrel export, a route table, a shared fixture), move that edit into one of them and make the other depend on it, or into the earlier shared task.
- Each placeholder names, in the plan, the task that replaces it. None is left after the last task, and a connect task proves the real path without the fake.

D. Size. A task is one slice a reviewer can accept or reject on its own, with its own tests: roughly 150 to 1,000 changed lines.

- Too small: a task that only adds an export, a config key, a type, a doc line or a rename. Fold it into the task that needs it.
- Too big: over about 1,000 lines. Split it where the files part.
- Split a smaller task too when its parts touch separate files and can run in parallel. A higher maximum must not join work that could run at once.
- Do not split one cohesive change across tasks just to add a wave.

E. E2E. When the spec has an "## E2E requirements" section, every case in it (TC-<n.m>) is covered by a task that writes it as an e2e spec, grouped by screen or flow, not one task per rule. Name the rules and cases each such task covers; a rule marked "Not e2e" is proved by the test its "## Testing" row names. It depends on the tasks that deliver the behaviour it tests. Without that section, AGENTS.md's e2e rule still applies: each user-visible or cross-component behaviour gets an e2e step. The spec's "## Testing" section says at which layer each behaviour is proved and which fakes and fixtures are needed: put each test in the task that delivers its behaviour, and each new fake or fixture in the earliest task that needs it.

F. Stories first. When the spec has a "## UI and Storybook" section:

- It names a next-stories folder: Task 1 is "Promote next stories". Its "**Files:**" is, pasted as printed, the output of `node {MAIN}/.agent/skills/dev-plan/scripts/next-stories.mjs files <slug>` run in the worktree. Its steps: run `next-stories.mjs promote <slug>`; on `CONFLICT=` lines resolve the markers in those files only, then `promote <slug> --finish`; run the tests and stories of the touched files. Never copy or retype a next file. No task writes those stories again.
- Its next stories were skipped: one task (or a few, cut by component group) adds or updates the stories it names, in apps/web/src/{ds,components,screens} with their @/mocks fixtures, listing new screen stories in screens/storyIds.ts screenStories.
  Every task that implements or wires that UI lists that task under "**Depends on:**". Say in the plan that this is a blocker from the spec, not an ordering preference.

G. Any new dependency goes under "## Needs approval", undecided. Every decision you made for the human is marked "Agent call:" with a one-line reason. Add no scope the spec does not state.

H. Work items. When the spec has a "## Today and what to build" section, every WI-<n> in it is delivered by at least one task. Build on what its "### Reuse" names instead of writing it again, follow its "### Order and size" where rules B and C allow, and give each "### Could break" and "### Rollout and setup" line a step in the task that causes it.

I. Docs. Plan the doc updates as AGENTS.md › Briefs says, for the docs the spec names. When several tasks change what one doc states, use one docs task that depends on them; rule D's minimum size does not apply to it. When the spec says "No doc change:", repeat that line with its reason in the plan.

Before you reply, check your own graph: for each task, could it start the moment its listed dependencies are merged, and does any other task that could run at the same time touch one of its files? Is any wait on the longest chain one that needs only an interface? Move that interface into the foundation.

Reply with:

```text
PLAN: <path>
TASKS: <count>
WORK ITEMS: <one line per WI-<n> of the spec: "WI-<n>: Task <n>, …"; or "none in the spec">
AGENT CALLS: <one line each, or "none">
NEEDS APPROVAL: <one line each, or "none">
OPEN: <anything in the spec you could not plan, and why; or "none">
```
