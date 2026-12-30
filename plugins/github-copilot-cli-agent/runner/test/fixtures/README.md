# GitHub Copilot CLI fixtures

Recorded from `@github/copilot` 1.0.129 against fake GitHub, Copilot and provider hosts with placeholder credentials
(see `../../../test/fixtures/spike.json`). Not checked with a real account. No file here is hand-written.

| File                              | Content                                                                                                                                                                                                                                                                                                               |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `copilot-hooks/events.jsonl`      | hook payloads, hooks registered under the PascalCase event names: a turn with a failed command, a file read, an edit, a new file and a command; a background command; a subagent; a `gh pr comment` call; an `ask_user` call; a resumed session; one more turn asked for by Stop; an unknown model; a refused API key |
| `copilot-transcript/events.jsonl` | the session log of the first of those turns                                                                                                                                                                                                                                                                           |

Scrubbed: the stack of each error is dropped; from the session log, the `system.message`, `instruction.update` and
`session.tool_baseline` records, the `transformedContent` of the user message and the cache details of
`session.usage_checkpoint` are dropped. `/home/runner` is the home folder of the run pod.
