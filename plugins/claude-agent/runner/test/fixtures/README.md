# Claude activity fixtures

`activity-*.json` are hook payloads for the activity mapper (`../../activity.mjs`), for Claude Code 2.1.323
(the pin when they were written; `runner.json` has the current one). They were written to the documented hook shapes of that version and scrubbed
(session id, paths and text are placeholders, no secrets). Date: 2026-12-17.

They are not yet captured from a live run: recapture them from a pod on the pinned version and diff
(docs/superpowers/specs/2026-12-16-run-agent-activity-design.md, AC9). `activity-stop-shell.json` carries a
`command` with a fake secret on purpose: the mapper must never put it on the wire.
