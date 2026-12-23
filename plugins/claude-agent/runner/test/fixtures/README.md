# Claude activity fixtures

`activity-*.json` are hook payloads for the activity mapper (`../../activity.mjs`), captured from a live `claude -p`
run of Claude Code 2.1.357 (the pin in `runner.json`) on a developer machine, then scrubbed: ids, paths and text are
placeholders, no secrets. Date: 2026-12-23.

Two are still hand-written because the run produced no such event: `activity-subagent-stop-empty-type.json` and
`activity-unknown-event.json`. `activity-stop-shell.json` carries a `command` with a fake secret on purpose: the
mapper must never put it on the wire.
