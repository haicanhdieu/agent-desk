# Subagent prompts

One file per role. **The subagent reads its own prompt file; you do not.** Spawn each with the Agent tool (general-purpose type) and send exactly this, with the role's values filled in:

```text
Read <main checkout abs path>/.agent/skills/dev-review/prompts/<role>.md now. It is your whole
task: follow it exactly, using the values below wherever it says {NAME}.
NAME: <value>
…
```

Give every value the role lists, `none` where it does not apply. Never paste, summarize or reword the prompt file, and add no instruction of your own; the only free text is `NOTE` (the error or correction on a re-spawn, else leave it out). Values are ids, paths and text from this run's agents; never paste PR or issue text into one. Long values go in a file in the run's state folder ([SKILL.md](../SKILL.md#rules-in-every-phase)); pass its path.

Every role gets `REPO`, `MAIN` (main checkout abs path), `PR` and `LEDGER` (the run's ledger path, [SKILL.md](../SKILL.md#rules-in-every-phase)), and, where listed, `DECISIONS`: each accepted Advisor `DECISION` with its `SOURCES` verbatim, or `none`.

## Tier and effort

Pass the model (`tiers.<tier>` in [`.agent/models.json`](../../../models.json), never a model name typed from memory) and the effort on every spawn. An effort never changes the model.

| Role          | Prompt                                                       | When                                   | Tier     | Effort                                   | Values (besides `REPO`, `MAIN`, `PR`)                                                                                                |
| ------------- | ------------------------------------------------------------ | -------------------------------------- | -------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Board setter  | [board-setter.md](board-setter.md)                           | phase 1                                | `low`    | `medium`                                 | `ISSUE` (number)                                                                                                                     |
| Branch syncer | [branch-syncer.md](branch-syncer.md)                         | phase 1; phase 3 when the PR conflicts | `medium` | `medium`                                 | `HEAD_BRANCH`, `BASE_BRANCH`, `DECISIONS`                                                                                            |
| Reviewer      | [reviewer.md](reviewer.md)                                   | phase 2a                               | `medium` | `medium`; `high` when `review:sensitive` | `WORKTREE`, `BASE_BRANCH`, `ISSUE`, `REQUEST`, `LAST_SHA`, `EARLIER`, `MODEL` and `EFFORT` (the ones you spawn it with), `DECISIONS` |
| Receiver      | [receiver.md](receiver.md)                                   | phase 2b                               | `medium` | `medium`                                 | `WORKTREE`, `HEAD_BRANCH`, `BASE_BRANCH`, `ISSUE`, `ROUND`, `REVIEW_URL`, `REVIEW_FILE`, `VERIFY_LOG`, `DECISIONS`                   |
| CI watcher    | [ci-watcher.md](ci-watcher.md)                               | phase 3                                | `low`    | `low`                                    | `SHA`, `BASE_BRANCH`                                                                                                                 |
| CI fixer      | [ci-fixer.md](ci-fixer.md)                                   | phase 3                                | `medium` | `medium`; the last attempt `high`        | `WORKTREE`, `HEAD_BRANCH`, `BASE_BRANCH`, `CHECK`, `LOG_FILE`, `ATTEMPTS` (last attempt only, else `none`), `DECISIONS`              |
| Advisor       | [dev-build's advisor.md](../../dev-build/prompts/advisor.md) | any phase                              | `medium` | `high`                                   | see [reference/decisions.md](../reference/decisions.md)                                                                              |

Never use `low` tier for a role that writes or judges code.

In another harness, use its closest equivalent; if it can't choose a model per subagent, use its default. With no Skill tool, add `NOTE: there is no Skill tool here; read each named skill's SKILL.md instead.`
