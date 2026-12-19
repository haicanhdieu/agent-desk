# shared-scripts

Scripts (and their tests) that more than one skill uses. A script only one skill uses lives in that skill's `scripts/` folder, with its test beside it. Skills never put scripts or tests under the app's `scripts/` folder; that folder is for app, CI and dev tooling.

Tests run with `pnpm exec vitest run --root .agent/skills <file> -t "<case>"`; types with `tsc -p .agent/skills`.
