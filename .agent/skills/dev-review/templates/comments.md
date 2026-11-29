# Comments

Post with `gh pr comment <pr> --body-file <file>` or `gh issue comment <n> --body-file <file>`. Plain everyday language, short ([AGENTS.md › Talking to humans](../../../../AGENTS.md#talking-to-humans)). Fill the `<…>` slots; drop a line whose slot is empty. Every comment starts with `**dev-review` so a later run can tell its own comments from a person's. `preflight.sh` matches the header `**dev-review: I stopped` exactly.

## Review (on the PR, once per request; posted by the Reviewer)

```markdown
**dev-review · review <r>/3** · <c> critical · <i> important · <m> minor

**Ready to merge: <Yes | No | With fixes>**
<1-2 sentences why.> Reviewed `<short sha>`.

| ID     | Severity | Where                                     | Problem   | Fix   |
| ------ | -------- | ----------------------------------------- | --------- | ----- |
| R<r>-1 | Critical | `apps/api/src/runs/runs.controller.ts:42` | <problem> | <fix> |

<Request 2+: "**Checked from earlier:** <id fixed in abc1234>, <id decline accepted>">
```

With no issues, drop the table and write "No issues found."

## Fixes (on the PR, once per fix pass; posted by the Receiver)

```markdown
**dev-review · fixes <k>/2** for [review <r>](<review comment url>)

| ID     | Result             | What changed, or why not                 |
| ------ | ------------------ | ---------------------------------------- |
| R<r>-1 | Fixed in `abc1234` | <what changed, plain words>              |
| R<r>-2 | Declined           | <reason and evidence: file:line or rule> |

Checked: <verify result; e2e specs run, or written but not run and why>
```

## Blocked (on the PR)

```markdown
**dev-review: I stopped before merging. This needs a human decision.**

**Problem:** <at most 2 sentences>

**Sample:** <optional, at most 5 lines: the open issue, the conflicting hunk, or the failing job and its evidence>

**Solutions:**

1. <one line>
2. <one line>
3. <one line>

**Suggestion:** <the option you'd pick and why, one line>

Reply here, move the issue back to **In review**, and run `/dev-review <pr>` again. The next run starts with a fresh review.
```

## Advisor decision (on the PR)

One per accepted decision, before re-dispatching the agent that asked, so a human can overrule it before merge.

```markdown
**dev-review: decided without a human:** <the question, one line>

**Decision:** <the ruling, one or two lines>

**Based on:**

- <source: path and section, and what it says, one line>

**If this is wrong:** <cost and how to undo it, one line>. It is listed in the PR's judgment calls; reply here if you disagree.
```

## Waiting for a human merge (on the PR)

```markdown
**dev-review:** the review passed and CI is green on `<short sha>`. This PR changes agent rules or CI, so a person needs to merge it.
```

## Merged (on the issue)

```markdown
**dev-review:** #<pr> is merged to `<target branch>` (<short sha>) after <r> review request(s): <f> issue(s) fixed, <d> declined, <m> minor left open. Ready for QA.
```
