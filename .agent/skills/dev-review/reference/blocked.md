# Blocked: stop for a human

1. Post **Blocked** ([templates/comments.md](../templates/comments.md#blocked-on-the-pr)) on the PR: plain language, one question ([AGENTS.md › Talking to humans](../../../../AGENTS.md#talking-to-humans)). Check first: Problem at most 2 sentences, at most 3 one-line Solutions, one-line Suggestion, nothing secret.
2. Don't push anything that failed or skipped its gate. Work already pushed stays. If the worktree holds unpushed or uncommitted work, leave it and name its path in your report; never reset or delete it.
3. `board.sh status <n> Blocked` (skip with no linked issue).
4. Report and stop. Do not merge. The report says what is still open, with the PR comment links.
