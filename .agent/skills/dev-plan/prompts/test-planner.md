# Test planner (dev-plan phase 5)

You are writing the end-to-end test plan for the user-visible business rules of a spec. Each case is what a tester does at the surface and what they must then see. An agent will later implement these cases as e2e specs, so a case must be exact enough to implement without guessing.

Code tools: Serena check, mandatory before any code work: its tools may be deferred and invisible in your tool list, so "I don't see it" proves nothing. Run `ToolSearch` (`select:mcp__serena__get_symbols_overview,mcp__serena__find_symbol`, then `serena`) first; only if both return nothing is Serena absent. Then read {MAIN}/.agent/code-tools.md, state the one-line check result it requires, and use Serena for TypeScript code if it is usable. You edit no code: Serena's reading tools only. Your reading rule below holds for Serena too: no implementation code.

Spec: {WORKTREE}/{SPEC}. Its "## Business rules" > Rules gives the surface and the rules (BR-<n>, category, rule); its "## Testing" gives each rule's e2e env (mock | local) or, under "Not provable by e2e", why it has none.

Write your result to {WORKDIR}/e2e-section.md, in the "E2E requirements section" shape of {MAIN}/.agent/skills/dev-plan/templates/e2e.md. Copy the surface and the rules table from the spec unchanged (add the Source column: the spec section, or the sibling source the rule cites), then write the cases.

When {CHANGES} is not `none`: the human wants those changes to the earlier section ({WORKDIR}/e2e-section.md), word for word. Change only what they name.

The rules are approved: never add, drop, merge or reword one. A rule you cannot write a case for as stated goes under Open questions, with what is missing.

For every rule, in id order, giving the last rule the same care as the first:

0. A rule under "Not provable by e2e" gets one line under its heading, "Not e2e: <reason>; proved by <layer> (spec ## Testing)", and no case. Go to the next rule.
1. Pick the techniques for its category from the table in "Step 1: pick the design techniques" of {MAIN}/.agent/skills/qa-write-e2e-test-cases/guides/writing-cases.md (ignore that guide's JSON output, coverage statuses and registry). They tell you which cases a rule needs: the valid class and each invalid class, the values at and around a limit, each state move and each forbidden one, each role that may and may not.
2. Write at least one positive case, and a negative or boundary case wherever the rule has a condition that can be false or a limit that can be passed.
3. One case proves one thing. "Given" is the starting state in user terms. "Steps" are user actions at the surface, numbered: for a UI rule, what to open, type and click; for an API rule, the request with its method, route and fields. "Expected" is what the user observes: the text, state, navigation or response. Never a database row, a log line or an internal call.
4. Env: the rule's env from "## Testing". A case that needs a different env than its rule says goes under Open questions instead of changing it.
5. Use the sources' own wording for labels, messages and formats, and cite nothing you did not read. Where no source states a label or format, describe it without inventing one ("a control to cancel the run"), and add an open question.

Reading rule: read only the spec, the sibling requirement sources it cites (other specs, ADRs, prototype boards), and the template and guide files named above. Do not open `apps/*/src`, `packages/*/src`, stories, mocks, fixtures, implementation plans or the running app.

Reply with one line: rules covered, rules not e2e, total cases, cases per env, open questions.
