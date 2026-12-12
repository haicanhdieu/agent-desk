# Phase 3: next stories (only when the spec's `UI:` is `yes`)

The UI is designed as the **next version of the real components, screens and stories**, in `apps/web/design/next-stories/<slug>/`. The product (`apps/web/src`) is not touched while planning. There are no HTML prototypes; never read `design/archived-prototype/`.

Every copy, rewrite and move is done by the script, never by retyping a file: `node <main checkout>/.agent/skills/dev-plan/scripts/next-stories.mjs <command> <slug> …`, run from the worktree (below: `next-stories.mjs`). Its commands are listed at the top of the file.

## Gate P1: draw the next version?

Report the screens and components from the `UI:` line, then ask ([templates/asks.md › Gate asks](../templates/asks.md#gate-asks)). Record the answer in `<workdir>/answers.md` as `Prototype: yes | no`.

- **No:** `stamp` the spec, then [phase 4](4-spec-approval.md). The spec keeps its Storybook-first blocker; its next-stories line says they were skipped.
- **Yes:** baseline, then draw.

## Baseline

1. `(cd <worktree> && devbox run -- pnpm install)`.
2. Spawn the **Prototyper** with the spec path and `STEP: baseline`. It clones the impacted stories, screens and components with the script and edits nothing.
3. Run `next-stories.mjs verify <slug> --baseline` yourself. It proves each copy equals the product apart from its recorded import and title rewrites, then typechecks, lints and renders them. It must print `CHECK=baseline clean`.
4. Commit the folder alone: `chore(web): clone baseline stories for <slug>`, ending with the session's attribution lines. Do not push.

## Draw

1. Resume the Prototyper with `STEP: draw`. It edits only files in the folder.
2. Run `next-stories.mjs verify <slug>` yourself; it must be clean, and `git -C <worktree> status --short` must show nothing outside the folder except the spec. Otherwise resume the Prototyper with the output.
3. Start Storybook in the background, on a free port: `(cd <worktree> && devbox run -- pnpm --filter @agentdesk/web exec storybook dev -p <port> --ci)`. Wait for it to answer, then `next-stories.mjs urls <slug> --port <port>`.

## Gate P2: the next stories

Report one link per new or changed story, the state each shows and the `SPEC GAPS`, in the shape of [templates/asks.md › next stories results](../templates/asks.md#next-stories-results). Then ask.

- **Changes:** resume the Prototyper with the human's words, word for word, verify again, report the links and ask again.
- **Drop:** stop Storybook, undo the baseline commit (`git -C <worktree> reset -q HEAD~1`, which keeps the uncommitted spec), delete `<worktree>/apps/web/design/next-stories/<slug>/`, record `Prototype: no` in `answers.md`, and continue as for a no at P1.
- **Yes:** stop Storybook. Resume the Spec writer with the story list and every change the human asked for during gate P2, word for word ([prompts/resumes.md › Spec writer, gate P2 yes](../prompts/resumes.md#spec-writer)), so the spec matches the stories and its `## UI and Storybook` section names the folder. Then `stamp` the spec and go to [phase 4](4-spec-approval.md).
