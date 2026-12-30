# Gemini CLI fixtures

Recorded from `@google/gemini-cli` 0.74.1 against fake Google hosts with placeholder credentials (see
`../../../test/fixtures/spike.json`). Not checked with a real account. No file here is hand-written.

| File                              | Content                                                                                                                                                                                                            |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `gemini-hooks/events.jsonl`       | hook payloads: a turn with a failed command, a file read, an edit, a new file and a command; a background command, a subagent and a `gh pr comment` call; a refused API key; one more turn asked for by AfterAgent |
| `gemini-transcript/session.jsonl` | the session log of the first of those turns                                                                                                                                                                        |

Scrubbed: the padded terminal cells in `returnDisplay` and `resultDisplay` are trimmed to their text, blank rows are
dropped, and repeated `PreCompress` payloads and other events of the later scenarios are left out. `/home/runner` is the
home folder of the run pod.
