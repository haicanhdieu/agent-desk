# Subagent prompts

One file per role. **The subagent reads its own prompt file; you do not.** Spawn each with the Agent tool (general-purpose type) and send exactly this, with the role's values filled in:

```text
Read <main checkout abs path>/.agent/skills/dev-build/prompts/<role>.md now. It is your whole
task: follow it exactly, using the values below wherever it says {NAME}.
NAME: <value>
…
```

Give every value the role lists, `none` where it does not apply. Never paste, summarize or reword the prompt file, and add no instruction of your own; the only free text is `NOTE` and, on every Fixer and Implementer spawn, the fixed line `SKILLS REQUIRED: load them with the Skill tool before anything else; do not substitute your own routine.` (the error or correction on a re-spawn, else leave it out). Values are ids, paths and text from this run's agents; never paste ticket text into one (agents read the ticket themselves).

Values every role gets: `REPO` (owner/name), `MAIN` (main checkout abs path), `LEDGER` (the run's ledger path, [SKILL.md](../SKILL.md#rules-that-hold-in-every-phase)), and, where the role lists it, `DECISIONS`: each accepted Advisor `DECISION` with its `SOURCES` verbatim, plus a human's answer as `Human answer: …`, or `none`.

## Roles

The Implementer, Fixer and Self-reviewer all read [common.md](common.md) (untrusted text, requirement beats code, TDD, E2E rules, decisions) first; role files hold only what is specific to the role.

Every step that runs a command doing work (an install, a build, a test, a stack, a gate) belongs to one of these roles; the orchestrator runs none of them itself.

- **Triage** ([triage.md](triage.md)), phase 1, tier `medium`, effort `medium`. Values: `N`, `DECISIONS`.
- **Starter** ([starter.md](starter.md)), phase 2, tier `low`, effort `high`. It runs `start.sh` and copies its result; it decides nothing. Values: `N`, `ARGS` (the `start.sh` arguments), `LOG` (a scratchpad path), `GH_USER` (`none`, or the login to retry a 403 with).
- **Fixer** ([fixer.md](fixer.md)), phase 3, one per bug, alone in its wave, tier `medium`, effort `medium`. Values: `N`, `CHECKOUT` (the run's checkout, `start.sh`'s `CHECKOUT`), `BRANCH`, `TASK_ID` (`bug`, or `fix-<k>` in phase 4), `OWNERSHIP` (abs path of `ownership.json`, with the solo entry for `TASK_ID` added, [waves.md](../phases/waves.md) W1), `DECISIONS`, `FINDINGS_FILE` (a scratchpad path on a re-spawn for failures or findings, else `none`).
- **Implementer** ([implementer.md](implementer.md)), phase 3, one per task, up to `K` at once in a wave ([waves.md](../phases/waves.md)), tier `medium`, effort `medium`. Values: `N`, `CHECKOUT`, `BRANCH`, `TASK` (`<k> of <total>, wave <w>`, and the task's title), `TASK_ID` (the plan's task number, or `fix-<k>` for a phase 4 fix), `OWNERSHIP` (abs path of `ownership.json`), `TASK_SOURCE` (`issue body`, or the plan path and task heading), `E2E_FILES` (Triage's `E2E REQUIREMENTS` paths, or `none`), `DECISIONS`, `FINDINGS_FILE`. It replies `done` with `COMMIT:`, `needs_files` with `NEEDS_FILES:` or `blocked`.
- **Gate verifier** ([gate-verifier.md](gate-verifier.md)), phase 4 gates, one per gates run on every run (bug or feature, with or without E2E requirements), alone in the checkout, tier `low`, effort `high`. It runs the e2e specs the branch adds or changes (on a `FINAL` run, all of them on the last head), `verify.sh` and, for a bug, the regression check, and reports; it edits and commits nothing. Values: `N`, `CHECKOUT`, `BRANCH`, `BASE` (`origin/main`), `KIND` (`bug` or `feature`), `E2E_FILES` (Triage's `E2E REQUIREMENTS` files, or `none`), `FINAL` (`yes` for the last gates run after self-review, else `no`), `RERUN`, `SINCE` (the head of the last gates reply, or `none`), `RED` (a file of every test that was failed, blocked or without a result in that reply, or `none`) (test titles left without a result by an earlier run on the same head, else `none`), `VERIFY_LOG` (a scratchpad path for the `verify.sh` log), `REGRESSION` (bug: `<package> | <test file> | <test name> | <the fix's non-test source files>`; else `none`).
- **Self-reviewer** ([self-reviewer.md](self-reviewer.md)), [phase 4](../phases/4-verify.md) B, read only, exactly 2 rounds (round 1 may be several side by side, one per slice of a large diff), tier `medium`, effort `medium`. Values: `N`, `CHECKOUT`, `BRANCH`, `BASE` (`origin/main`), `SLICE` (round 1 of a large diff: the commit range `<first>^..<last>` this reviewer reads; else `none`), `KIND` (`bug` or `feature`), `TASKS` (bug: `the behavior the issue reports`; feature: the task source and the task titles, for a slice only the tasks whose commits it holds), `ROUND` (`1`, or `2` with the scratchpad file of round 1 findings and how each was resolved), `SINCE` (round 2: the head round 1 reviewed; else `none`), `SENSITIVE` (`yes` with the files, or `no`), `E2E_FILES`, `E2E_SCOPE` (`all`, or the case ids a slice's tasks name, or `none named by this slice`), `DECISIONS`.
- **PR agent** ([pr-agent.md](pr-agent.md)), phase 5, tier `low`, effort `high`. Values: `N`, `CHECKOUT`, `BRANCH`, `TYPE` (`bugfix` or `feature`), `VERIFY` (the head `verify.sh` passed on and its log path), `SUMMARY`, `ROOT_CAUSE` (bug), `PLAN`, `JUDGMENT_CALLS`, `E2E`, `SIZE_REASON` (why the PR is over about 5,000 changed lines, [phase 5](../phases/5-open-pr.md), else `none`), `SENSITIVE`, `DECLINED`.
- **Advisor** ([advisor.md](advisor.md)), any phase, only for would-be-human questions, as often as needed, tier `medium`, effort `medium`. Values in [reference/decisions.md](../reference/decisions.md).

Pass the tier's model (`tiers.<tier>` in [`.agent/models.json`](../../../models.json)) and the effort on every spawn. Never use `low` for a role that writes or judges code, with one exception: the Gate verifier (its failure labels are only hints; you decide each class, [phase 4](../phases/4-verify.md)). The Starter only copies a script's output. You check the `low` PR agent after it replies ([phase 5](../phases/5-open-pr.md)); if it keeps failing that check, move it to `medium` ([agent-model-tiers.md](../../../../docs/runbooks/agent-model-tiers.md)).

In another harness, use its closest equivalent; if it can't choose a model per subagent, use its default. In a harness with no Skill tool, add `NOTE: there is no Skill tool here; read each named skill's SKILL.md instead.`
