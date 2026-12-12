# Run Storybook and check visual parity

How to browse the design system and screens in Storybook, and how to run the legacy screenshot comparison with the retired prototype. The rules (stories required, tokens only) are in [frontend.md](../conventions/frontend.md).

**Applies to:** anyone changing `apps/web/src/{ds,components,screens}`.

## Storybook

```sh
devbox run storybook          # http://localhost:6006
```

It doesn't need the backend. Stories read fixtures from `@/mocks`. Every story is also rendered and axe-checked by `pnpm --filter @agentdesk/web test` (`stories.smoke.test.tsx`).

## Next stories

Planned UI lives in `apps/web/design/next-stories/<slug>/` (a mirror of `apps/web/src`), and Storybook lists it under `Next/<slug>/`. From the worktree root:

```sh
NS=.agent/skills/dev-plan/scripts/next-stories.mjs
node $NS init <slug> --spec <spec>
node $NS chain <slug> <story file> <changed file>...   # copy the story and what lies between
node $NS verify <slug> --baseline                      # the copies match the product
# edit the copies; add <slug> <path> / remove <slug> <path> for new and dropped files
node $NS verify <slug>                                 # typecheck, lint, render and axe
node $NS urls <slug> --port 6006                       # one link per story
node $NS promote <slug>                                # into apps/web/src, folder deleted
```

A folder of a spec that is not built yet can sit on `main`. If its design has been overtaken, delete the folder.

## Visual parity with the retired prototype (legacy)

The boards under `design/archived-prototype/` are frozen. Use this only to check a screen that a change should not have altered.

1. Once only, install Chromium: `devbox run playwright-install`. Or point `PARITY_CHROMIUM` at a Chromium binary you already have.
2. Build Storybook and take the screenshot pairs:

   ```sh
   pnpm --filter @agentdesk/web build-storybook
   devbox run parity
   ```

3. Open `apps/web/parity-out/<Board>.story.png` next to `<Board>.proto.png`.

Notes:

- The parity script loads Google Fonts, so it needs network access.
- `parity-out/` and `storybook-static/` are gitignored. Never commit them.
