# Phase 1: Brainstorm with parallel area analysts

Five **Analysts** explore the requirement at once, one per area: `business`, `architecture`, `ui-ux`, `testing` and `developer` (deep-dive lists in [prompts/areas/](../prompts/areas/); each owns one spec section). The first four design. The `developer` surveys what the code does today, then reviews the other four's findings against it, so gaps are settled between the analysts before the human is asked anything. You triage what they ask and relay it to the human. Ends when every active analyst has replied `STATUS: design`.

Each analyst decides what the project's constraints settle (`Follows:`), decides what it is confident about (`Agent call:`), and asks the human, through you, only what it is not confident about or where options are about equally good. It keeps its findings in `<workdir>/areas/<area>.md`.

## 1. Spawn

Create `<workdir>/areas/`. Spawn the five analysts **in one message**, each with its `AREA`; the `developer` with `STEP: survey`, the others with `STEP: none`.

## 2. A round

A round has two parts:

1. **Design.** Every analyst you spawned or resumed for the round has replied (in round 1 the `developer` replies `STATUS: surveyed`).
2. **Developer review.** Resume the `developer` to review ([prompts/resumes.md › Developer, review](../prompts/resumes.md#developer-review)). While it replies `STATUS: findings`, run one **exchange**:
   - record each `F<n>` in `<workdir>/triage.md` ([templates/asks.md › Triage file](../templates/asks.md#triage-file));
   - resume, all in one turn, each analyst a finding is addressed to, with its findings word for word ([prompts/resumes.md › Analyst, developer findings](../prompts/resumes.md#analyst-developer-findings));
   - when they have replied, record each `accepted` or `rejected`, and resume the `developer` to review again with their `FINDINGS:` lines.

   **Cap: 2 exchanges per round.** The message after the second says no exchange is left; the developer then replies `STATUS: questions` or `STATUS: design`, with what is still disputed under `CONFLICTS:`.

The round ends when the developer replies `STATUS: questions` or `STATUS: design`. Triage uses each analyst's latest reply of the round, so a question a finding settled is not asked. You never judge a finding, drop one, or answer it for an area.

An analyst that replies `STATUS: not-applicable` is inactive from then on and is never resumed, except for a developer finding that something in its area does change. An analyst that replied `STATUS: design` stays active: a later answer may change its design.

When every active analyst's last reply is `STATUS: design` and none of those replies has a `CONFLICTS:` line other than `none`, go to [Ready](#4-ready). Otherwise triage.

## 3. Triage and relay

1. Read every analyst's latest reply, if it is `STATUS: questions`. For each question, set one disposition in `<workdir>/triage.md` in the shape of [templates/asks.md › Triage file](../templates/asks.md#triage-file): `ask`, `merged into T<n>`, `hand-off` or `ask (conflict)`. Also turn every `CONFLICTS:` line (in any reply) into an `ask (conflict)` row, unless the two areas already agree in their findings files; one row per disagreement, even when both areas report it.
2. Order the `ask` rows: a question others `DEPENDS ON` first, business before the areas that depend on it, then by how much the answer changes what gets built.
3. Ask the human each `ask` row, one message each, in the shape of [templates/asks.md › Relaying a question](../templates/asks.md#relaying-a-question). Do not answer for them, drop a question, or merge two that are not the same decision.
4. Append each question and the human's answer, word for word, to `<workdir>/answers.md`.
5. When the round is answered, resume the analysts, all in one turn, with the whole round's answers, the hand-offs that concern each, and the other areas' findings files ([prompts/resumes.md › Analyst, each round](../prompts/resumes.md#analyst-each-round)). That starts the next round. Whom to resume:
   - every analyst that replied `STATUS: questions`;
   - an analyst already at `STATUS: design` only when an answer, a hand-off or a conflict of this round touches its area; `testing` whenever a business answer changed or added a rule; **all of them when unsure**;
   - the `developer` always, but last: it is the second part of the round, after the others have replied.

   An analyst left out keeps its design; the Spec writer's `OPEN` lines catch a gap between areas.

**Cap: 3 rounds of questions.** When you send the answers to the third, say that no more questions are possible; whatever is still open, each analyst decides and marks `Agent call:`. A conflict still open after the cap is listed under `Unresolved conflicts` at gate AR for the human to settle there.

## 4. Ready

Every active analyst's last reply is `STATUS: design`. Check:

- the `developer`'s last reply came after every other analyst's last reply; if not, resume it to review (that review is a round's second part, exchanges included);
- its `READY:` is `yes`; a work item that is not ready is a question to relay (once: not again when a `CONFLICTS:` row already asks it), or, after the cap, a line you list for gate AR;
- each reply has every design field of its area file, and `<workdir>/areas/<area>.md` exists for each;
- no `CONFLICTS:` line is left, except one still open after the cap, which you list for gate AR.

Missing: resume that analyst once to fix it. Then go to [phase 2](2-design-and-spec.md).

**Update mode:** when every active analyst replied `CHANGES: none`, tell the human the spec already covers the requirement, and stop unless they want the plan redone (then [phase 4](4-spec-approval.md)).
