# Phase 4: Verify

Runs once per run, on the run's checkout (`CHECKOUT`, written `<checkout>` below) against `origin/main`, after every wave is done. Ends with the branch's **gates green** and its **self-review done** on the current head, or a stop. Nothing runs in parallel here except read-only Self-reviewers (round 1 slices, [B](#b-self-review-at-most-2-rounds-no-advisor)).

Two parts, in this order: **Gates** (fix until green), then **Self-review** (exactly two rounds, integration-test assertions included). Every command in this phase runs in a subagent: you spawn, read replies, decide classes and the next step, and run nothing yourself ([SKILL.md](../SKILL.md#rules-that-hold-in-every-phase)).

## A. Gates: e2e, lint, types, unit tests, regression check

Run after every wave is done ([waves.md](waves.md)), and again after every fix. One **Gate verifier** ([prompts/gate-verifier.md](../prompts/gate-verifier.md)) runs every gate on one head, for every run: bug or feature, with or without E2E requirements. Spawn it alone in the checkout (no builder running) and wait. **Never skip it**, for any reason (a red unit test, a long stack start, a hurry), and never run any of its gates yourself. It runs, in order:

**Memory.** The gates are the heaviest part of the run, so the Gate verifier runs alone, and runs the stack, each `vite build`, each Playwright run (`--workers=1`) and `verify.sh` under the memory guard ([Memory budget](../SKILL.md#memory-budget)). A command the guard stopped twice comes back as `MEMORY: needs_input`: a stop condition for the Advisor, never a passed or skipped gate.

1. the e2e cases the picker (`select-tests.mjs`) selects for this change, mock and local: the cases the fix changed or added, and what directly covers them. The first gates run of a run has no earlier result, so it uses the branch scope (the specs this branch adds or changes). In a runner pod it holds the pod's turn while its stack is up, so other installs and tests wait;
2. **`verify.sh`**: `fix`, lint and typecheck per touched package (the whole branch), and the unit and integration cases the picker selects for the change (one import level deep, never a whole file), even when the e2e found product bugs, so the builder gets every failure at once;
3. **bug only, the regression check**: the regression test must fail without the fix.

It only runs and reports: it edits and commits nothing, test code included (the regression check's own revert is restored before it replies). Values ([prompts/README.md](../prompts/README.md)): `KIND`; `E2E_FILES` (Triage's `E2E REQUIREMENTS` file, or `none`); `RERUN`; `NEXT` (`<state folder>/next.txt`, the scope the last verdict wrote; `none` only when a ledger rule says `always pass SINCE none`); `GATE_ROWS` (`<state folder>/gate-r<k>.jsonl`, the same file again on a `RERUN`); `FINAL` (`yes` only for the last gates run, below; else `no`); `VERIFY_LOG` (`<state folder>/verify-r<k>.log`, `k` counting this run's gates runs); `REGRESSION` (bug: `@agentdesk/<pkg> | <test file> | <test name> | <non-test source files>`, from the Fixer's `TEST` line and its `Task: bug` and `Task: fix-<k>` commits, `git -C <checkout> log --stat --grep "^Task: \(bug\|fix-[0-9]*\)$" origin/main..HEAD`; else `none`). It releases the pod's turn before it replies, and a re-spawned one first frees a turn that an earlier one left held; you never run `pod-lock.sh`. A Gate verifier that failed or died is a technical failure: spawn it once more with the error in `NOTE`; a second failure is a stop condition for the Advisor.

Green on a new head: push it ([Keep origin current](3-build.md#keep-origin-current)) before the next step.

**Final run.** When self-review is done and the gates are green, the **last** gates run uses `pr-gates.sh` in place of `verify.sh` for its part B (Gate verifier value `FINAL: yes`). It also runs part A over the whole branch (no `--since`, no `--red`): every e2e case the branch changed or added, on the last head, so a fix that broke an earlier case shows before the PR opens. It skips part C and reports it `not rerun (FINAL)`. A red result goes to a fix builder like any gate failure; after the fix, the final run starts again on the new head. The PR agent then reuses its result.

**No repeated checks.** Builders run only the tests they wrote. The Gate verifier's run is the one local gate; the PR agent runs `pr-gates.sh`, which reuses the last gate's result on the same head and reruns nothing. Full suites and integration shards are CI's job.

**Cases only, by anyone.** No role runs a package's whole test suite, a whole e2e folder, a whole test or spec file, or a loop over test files. Every run names files and cases. This holds for builders, the Gate verifier, the PR agent and you (in a `NOTE` too), also "to be safe" and also when asked by a human answer. The only whole run is remote CI on the PR.

**Specs outside the change.** A failing test that the branch did not change, that no changed file is imported by, and that the ticket does not name, is not a local gate. Do not fix it locally, do not run it locally, and never hold the PR or ask a human about it. Note it for the PR body under "left to CI". If CI shows it red on the PR, the review step fixes it there.

### Fix until green (no round cap)

Any red result, product or test, goes back to a **Fixer**, for a feature too (there the requirement is `E2E_FILES` and the task source; `medium` tier, `medium` effort; never the Gate verifier), then the gates run again on the new head. One fix builder at a time: give it task id `fix-<k>` (`k` counts this run's fix builders from 1) and [solo ownership](waves.md#w1-compute-the-waves); it commits through `cd <checkout> && bash <main checkout>/.agent/skills/dev-build/scripts/commit-task.sh <abs ownership.json> fix-<k> <abs msg-file>` ([waves.md W2](waves.md#w2-run-a-wave)), so its commits carry `Task: fix-<k>`. Which task wrote a file: `git -C <checkout> log --format='%h %(trailers:key=Task,valueonly)' origin/main..HEAD -- <file>`. On a new head, a fresh Gate verifier gets `RERUN: none` and the same `NEXT` file: you never work out or pass `SINCE` or `RED` yourself. **A passed case stays passed until a fix changes it, or changes a file it imports directly; then the picker selects it again.** Mock ticket cases also run again on every product change; local ones only when red, touched, or before a selected case of a serial group. A case that was red stays in `RED` until it passes. The branch scope comes back by itself when a round left something unnamed, after a rebase (the sha is no longer an ancestor) and in the final run. Lint and typecheck still cover the whole branch every time. Repeat until every check is green. There is no round cap, because green is required. After each Gate verifier reply, update the ledger's checks (`ledger.sh check <ledger> verify.sh <x|-> @<head>`, and one each for mock e2e, local e2e and the regression check, with the pass count), and when a fix builder fails or stalls, `ledger.sh block <ledger> fix-<k>` with how many tries so far.

**Classify every failure against the requirement first** ([common.md](../prompts/common.md), "Requirement beats code"). A failing unit or e2e test is one of:

- **Product bug:** the product does not do what the requirement says. Fix the **product code**. Never change the test to match the bug.
- **Test bug:** the product meets the requirement and the test is wrong (selector, wait, setup, fixture, an assertion that departs from the requirement). Fix the **test**, toward the requirement.
- Cannot tell: product bug.

You decide the class from the requirement (the task text, the case's Given/Steps/Expected, or for a bug the behavior the issue reports), not from the builder's or the Gate verifier's word. Put it in the "Failing checks" part of the `FINDINGS_FILE` (`<state folder>/findings-fix-<k>.md`) (the path of the verdict's `FAILING` file, which holds the verbatim errors, its class, and the requirement text it fails; earlier `findings-fix-*.md` paths for the same case. A cause you suspect but have not proved goes on a line starting `HYPOTHESIS (unverified):`, never stated as fact) and spawn a fresh fix builder with it. A lint or typecheck failure is simply fixed. A regression test that passed without the fix goes to the Fixer as a failing check: the test does not reproduce the bug.

**Stuck check.** The same check fails with the same error after 3 consecutive fix attempts: a stop condition for the Advisor ([decisions.md](../reference/decisions.md)); it rules the next approach, never waives the check. Stop only on its `needs_human`.

## Read the Gate verifier's reply

**The verdict first, from the files, not the reply:**

```sh
node <main checkout>/.agent/skills/dev-build/scripts/gate-verdict.mjs verdict <checkout> origin/main \
  --rows <GATE_ROWS> --log <VERIFY_LOG> --next <state folder>/next.txt --out <state folder>/r<k> [--e2e-ids <E2E_FILES>] [--final]
```

Pass `--final` on the final run. Run it once per gates run. `VERDICT: RED` is red whatever the reply says; `GREEN` still needs the checks below (regression, skips, stack, tree). `FAILING` is the fixer's evidence. With `NO_ENGINE`, local specs show as without a result: the one exception below still applies.

- **VERIFY:** green only when its exit is 0, `VERIFY: PASS`, every `EXIT:` is 0, no `FAIL:` line, `TREE CLEAN AFTER: yes`, and its `HEAD` equals `git -C <checkout> rev-parse HEAD`. On red, give the failing command's block to the builder verbatim. An integration test it calls unavailable (no container engine) is a failure, not passed. `not rerun (RERUN)` is green only when the reply that sent the `RERUN` had a green `VERIFY` on the same head.
- **REGRESSION** (bug): `FAILED WITHOUT FIX`, and the restore line printed nothing. `PASSED WITHOUT FIX`, a missing result or a dirty restore is red. `not rerun (RERUN)` follows the rule above.
- **PRODUCT_BUG and TEST_ISSUE:** the label is only a hint. For each one, open the case (or the issue's behavior), the assertion and the code, and decide the class yourself ([Fix until green](#fix-until-green-no-round-cap)). Then it goes to the builder that owns the code, like a `verify.sh` failure (fixed, not assessed), with your class, the case id, its Expected text, the verbatim error and the file:line. Then the gates run again.
- **ENV_ISSUE / ENV_BLOCKED:** a failed check, never passed. Spawn the Gate verifier once more with the evidence in `NOTE`; still failing is a stop condition for the Advisor (it may rule how to free the stack; it never waives the run). Never start, stop or debug the stack yourself.
- **A partial run** (`NOT RUN` is not `none`, a `TEST LIST` title has no passed, failed or blocked line in `RESULTS`, or `MEMORY` shows a command that ended early with tests left): red, never "remaining cases not run". Memory, a killed process, a guard stop, a pod restart or a slow machine is never a reason to accept it. `RERUN` is only for tests that a killed process left without a result, once per head. Blocked tests go to the fix builder with the failure that blocked them; their serial group runs again after the fix. These re-runs are part of the same gates run. If the same single test still dies from memory alone on a fresh stack, or `MEMORY` says `needs_input` (the guard stopped a command twice), it is a stop condition for the Advisor, which may rule how to make it fit (stop other processes, reorder the work, split the spec through the builder) but never waives it. If the run itself was resumed after a crash during this phase, spawn the Gate verifier for every test without a result on the current HEAD.
- Its `HEAD` must equal `git -C <checkout> rev-parse HEAD`, the HEAD you spawned it on (a commit by the verifier is rejected: a fix builder undoes it in a new commit, then run the gates again); `STACK STOPPED` and `TREE CLEAN AFTER` are `yes`.

Then all of these hold, or the gates are red:

- its `SKIP GREP` is empty; with E2E requirements, its `SPECS` is not "no e2e spec added or changed on this branch" (without them, no spec is allowed and goes to the PR agent as that sentence). On a run with `SINCE`, "no e2e case selected for this change" is allowed when an earlier gates reply on an ancestor head has every ticket case passed and no fix since changed those cases or a file they import directly;
- its `NOT RUN` and its `BLOCKED` are `none`, and every title in its `TEST LIST` has a passed line in `RESULTS` on that HEAD, or carried forward by the rule above (count them yourself against the list's total); `failed` and `blocked` both keep the gates red;
- `FAILURES` is `none`. One exception, from [AGENTS.md](../../../../AGENTS.md) (E2E for every implementation): `NO_ENGINE`, the machine has no container engine and is not a runner pod (the `ENV` line's env:detect output shows it). Then the mock specs must still have run and passed, and you give the PR agent the local specs as "written, not run", never as passed. A runner pod is never `NO_ENGINE`; a stack that failed to start on a machine that has an engine is a failed check.

A failing e2e spec means the product is wrong until someone shows, by quoting the case, that the spec departs from it. Never accept "the test was wrong" on the word of the builder or the Gate verifier: open the case and the assertion.

## Check e2e test fixes

Applies to every builder commit that fixes an e2e test: for a failing spec, a test bug or an `E2E` finding, in a task or a fix. Find them in git (`git -C <checkout> log --stat <head before the fix>..HEAD`), not only in the reply's `TEST FIXES`. For each, open its diff (`git -C <checkout> show <sha>`) and the case. It touches only `apps/web/e2e/`, it moves the test toward the case's Given/Steps/Expected, and it does not loosen an assertion, delete a test, add skip/fixme/only or an unexplained timeout. A fix that fails this check is a product bug hidden by the test: have a fix builder undo it (a new commit through `commit-task.sh`; never amend or rewrite history) and send the original failure as a product bug.

## B. Self-review: at most 2 rounds, no Advisor

Starts only on green gates. It is two rounds and then self-review is done: a third round or an Advisor call is never added.

1. **Round 1.** Spawn the **Self-reviewer** (`ROUND: 1`, `SINCE: none`) on the branch's whole diff, `origin/main...HEAD`. It reads from git only. With E2E requirements it gets `E2E_FILES` and `E2E_SCOPE` (`all`) and checks each rule and case in scope against the e2e specs and the product code; never pass `none` to drop that step when Triage named a file. It also reads the Docker-only integration tests (`*.int.test.ts` and snapshots), which can't run locally, for assertions that encode behavior this branch changed (`INT TESTS`); each one is a finding. `SENSITIVE` is `yes` when the changed files hit a [sensitive path](../../../../docs/conventions/git-workflow.md#sensitive-paths) (`git -C <checkout> diff --name-only origin/main...HEAD`; [`scripts/flags.sh`](../scripts/flags.sh) `sensitive()` helps; when in doubt, yes).
2. **Judge the findings, then fix them all** ([Findings](#findings) below). Then run **A** again until green. Note the head as `SINCE`.
3. **Round 2.** Save its reply as `review-r2.md` when it comes back. Spawn a fresh Self-reviewer (`ROUND: 2`, `SINCE: <that head>`, plus the state-folder file of round 1 findings and how each was resolved, `review-r1.md`). It reviews only what changed since round 1.
4. Judge and fix its findings the same way, run **A** again until green, and self-review is **done**. After each round, `ledger.sh check <ledger> self-review <x|-> <round>/2`. Nothing is re-reviewed after that.

**A large diff: round 1 in slices.** Count the changed lines as for the PR size cap ([git-workflow.md §3](../../../../docs/conventions/git-workflow.md#3-pull-requests): `git -C <checkout> diff --numstat origin/main...HEAD`, added plus deleted, without lockfiles, migration snapshots and fixtures). Over about 5,000, round 1 is split: walk the commits oldest first (`git -C <checkout> log --reverse --numstat --format='%h %(trailers:key=Task,valueonly)' origin/main..HEAD`) and cut them into slices of consecutive commits of at most about 5,000 changed lines, never splitting one commit (a bigger one is its own slice). Spawn one read-only Self-reviewer per slice, side by side (at most `K` at once, [waves.md W1](waves.md#w1-compute-the-waves)), each with `SLICE` (its commit range, `<first>^..<last>`), its own `SENSITIVE`, and as `E2E_SCOPE` the cases its tasks name (the cases no task names go to the last slice), so every case in scope is in exactly one slice. Put all their findings in one round 1 findings file and fix them as usual, one builder at a time. Round 2 and every fix stay serial: one Self-reviewer on what changed since round 1. Tell the PR agent the size reason ([phase 5](5-open-pr.md)).

A finding you cannot rule real or not after reading the code is **not** an Advisor question here: treat it as real when the scenario is plausible, otherwise decline it, and list it under judgment calls for the PR. A declined finding is listed there too.

The E2E coverage checks (these must hold at the end of round 1, and again for any case whose test or code changed in round 2):

- the Self-reviewers' `E2E COVERAGE` (all slices together) has a line for every case in scope (count the `TC-` ids yourself: `git -C <checkout> show HEAD:<file> | grep -c "^| TC-"`), and none says `no test`;
- every case marked `matches` names a test that the last Gate verifier's `RESULTS` show as run and passed on the head.

## Findings

Self-reviewer `findings` are real until you read the code and rule otherwise. Every finding that holds is fixed, minor ones and nits included; none is left for the PR. Out-of-scope changes go back to the builder to remove.

Findings go to the builder that owns the code: write them to a state-folder file (a "Findings to assess" part) and spawn a fresh builder with it as `FINDINGS_FILE`.

**Builders re-verify findings; they do not obey.** A finding is a claim. The builder fixes only what passes the [validity test](../reference/severity.md#validity-test-before-anyone-fixes-a-finding) and declines the rest with a reason and evidence. Check its `ASSESSMENT`, `DECLINED` and `UNSURE`: open the cited file:line or test for each decline and accept it only if it holds; otherwise spawn it once more with your counter-evidence, and if you still disagree, the finding stands as real and is fixed. A finding closed as declined is listed under judgment calls in the PR body. Never re-send a declined finding that you accepted.

**An `E2E` finding is judged against the rule, not the code.** The builder may decline one only by quoting the rule or case text that shows the finding misreads it; "the code does otherwise", "the test passes" and "the rule is outdated" are not grounds, and you reject such a decline. The fix goes into the product code, or into the e2e spec where the spec departs from the case. Nobody in this run edits the `## E2E requirements` section, deletes a case's test, or marks one skip: a rule that looks wrong, or an `E2E RULE:` finding, goes to the Advisor, which must escalate a changed or unmet requirement to a human. This is the one question the Advisor still takes during self-review.

## Stopping

Never go on over a red gate, never claim success or open the PR on output you did not see pass. On a stop, only after the Advisor said `needs_human`: push the branch, post **Needs clarification** ("I stopped", `Stopped at: verify, gates` or `verify, self-review round <r>`, the verbatim failing command and last output lines, or the open `E2E RULE:` finding), `board.sh status <n> Blocked`, report. Never ask the Advisor to waive a failing check, only how to fix it. `format:check` fails repo-wide until the one-time reformat lands; `fix` covers your files.
