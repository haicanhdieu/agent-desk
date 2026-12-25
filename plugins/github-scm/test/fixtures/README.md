# GitHub fixtures

Recorded-shape answers with invented values only.

- `*.json` and `*.txt` here: the GitHub REST API reference (docs.github.com/rest) and GraphQL reference
  (docs.github.com/graphql), used by the unit tests.
- `../../gate/spec.ts` holds the broker gate's fake answers inline: REST as above, and one GraphQL answer per operation
  the pinned `gh` (`GH_VERSION` in `images/runner/Dockerfile`) sends. A `gh` upgrade that sends a new operation shows
  in the gate as `unknown_request` with the query.
