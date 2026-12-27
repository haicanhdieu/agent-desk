import { randomInt } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import {
  AgentDto,
  ProjectDto,
  RuleDto,
  RunListResponse,
  RunLogResponse,
  SetupScriptDto,
  type RunDto,
  type RunnerSize,
  type UpdateProjectRequest,
} from '@agentdesk/contracts';
import {
  API,
  CommentResult,
  FAKE_STATE_DIR,
  asPlatformAdmin,
  commentOn,
  commentOnNewTicket,
  createBareProject,
  defaultRunnerId,
  deskAgentUrl,
  endLiveRuns,
  lifecycleTexts,
  mappedAuthorOn,
  newPluginOrg,
  ok,
  podInput,
  platformOrgIdBySlug,
  podLogLines,
  postedComments,
  postFakeComment,
  runHeader,
  runOf,
  seedOrgLimits,
  seedProjectLimits,
  setRunnerSize,
  signInAndCreateProject,
  touchPodFile,
  transcriptOf,
  waitForStatus,
  type PluginOrg,
  editLimits,
  fillIdleSeconds,
  limitsCard,
  saveLimitsPane,
} from './helpers';
import {
  REPO_P1,
  REPO_P2,
  buildCast,
  createFakeProject,
  disposeCast,
  providerUserOf,
  type Actor,
  type Cast,
} from './rbac-cast';

/*
 * Idle pod release (#692), local e2e: settings, idle release, countdown, Keep session, permissions and ticket replies
 * (BR-1 to BR-21, BR-32 and BR-36; the mock-only cases are in e2e/mock/idle-countdown.spec.ts), then the time limit,
 * endings, kept runs and requeue (BR-22 to BR-29, BR-31, BR-33 to BR-35, BR-37 to BR-43 and BR-45 to BR-50; BR-30 for a
 * finished run and BR-44 for a pod with no saved session; the paused keep time (1 h at least) and the retry of a pod that
 * cannot start are proved by the worker's tests).
 *
 * The requeue cases limit their own org's capacity (guarantee 0), so the platform's pool needs that much free.
 *
 * The stack must run with the default RUN_IDLE_END_SECONDS (unset): any other value overrides the project's idle time,
 * which these cases set through the project API. So do not run this spec on the short-idle stack of run.spec.ts.
 *
 * Fake pod seams used here: `--fake-done`, `--fake-long-turn` (a turn stays open until `release-turn`), a line appended
 * to the pod's `pane` (output with no agent state change) and the runner's `agentdesk: state ...` lines appended to the
 * pod's `log` (an agent that goes back to work by itself: the fake pod only starts a turn on typed input),
 * `--fake-exit-ok` (the agent program ends by itself), `--fake-setup-fail` in the runner's setup script, a `hardkill`
 * file (a lost pod) and a file written into the run's volume (a change that was not pushed). For a requeued run the fake
 * pod writes the continue prompt of the agent's runner `commands.sh` to its `pane` file: TC-41.1 reads it there.
 */
test.describe.configure({ timeout: 240_000 });

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

const IDLE_ERROR = 'Enter a time from 30 seconds to 10 minutes.';
const KEPT_ERROR = 'Enter a whole number, 1 or more.';
const CONTINUE_PROMPT =
  'Agent Desk: this run was stopped at its time limit to free a pod for another run, and a pod is free again. Resume your tasks from where you stopped. Background processes and /tmp are gone.';
const USED_UP = 'Kept twice in a row. Type in the terminal to keep the session.';

const idleField = (page: Page) => page.getByLabel('Pause after no activity', { exact: true });
const keptField = (page: Page) => page.getByRole('textbox', { name: 'Sessions to keep at most, number' });
const keptNoLimit = (page: Page) =>
  page.getByRole('radiogroup', { name: 'Sessions to keep at most' }).getByRole('radio', { name: 'No limit' });
const keepGoing = (page: Page) => page.getByRole('radio', { name: /^Keep going/ });
const pauseTheRun = (page: Page) => page.getByRole('radio', { name: /^Pause the run/ });
const liveCard = (page: Page) => limitsCard(page, 'Live runs');
const savedCard = (page: Page) => limitsCard(page, 'Saved sessions');
const saveButton = (page: Page) => page.getByRole('button', { name: 'Save limits' });
const timer = (page: Page) => page.getByRole('main').getByRole('timer');
const keep = (page: Page) => page.getByRole('button', { name: 'Keep session' });
const pausesAt = (page: Page) => page.getByText(/^Pauses at \d\d:\d\d:\d\d$/);
const terminal = (page: Page) => page.getByRole('group', { name: 'Claude Code terminal' });
const status = (page: Page, label: string) => runHeader(page).getByText(label, { exact: true });
const resumeButton = (page: Page) => page.getByRole('button', { name: 'Resume', exact: true });
const reopenButton = (page: Page) => page.getByRole('button', { name: 'Reopen session' });

const limitsUrl = (handle: string, projectId: string) => `${deskAgentUrl(handle, projectId)}?tab=limits`;

async function openLimits(page: Page, handle: string, projectId: string): Promise<void> {
  await page.goto(limitsUrl(handle, projectId));
  await expect(page.getByRole('heading', { name: 'Limits', level: 1 })).toBeVisible({ timeout: 30_000 });
  await expect(liveCard(page)).toBeVisible();
}

async function saveAndReload(page: Page): Promise<void> {
  await saveLimitsPane(page);
  await page.reload();
  await expect(liveCard(page)).toBeVisible({ timeout: 30_000 });
}

async function projectOf(api: Page['request'], projectId: string): Promise<ProjectDto> {
  return ProjectDto.parse(await ok(await api.get(`/api/projects/${projectId}`), 200, 'project'));
}

async function setIdle(api: Page['request'], projectId: string, idleEndSeconds: number): Promise<void> {
  await ok(await api.patch(`/api/projects/${projectId}`, { data: { idleEndSeconds } }), 200, 'set the idle time');
}

/** One signed-in owner with a project of the given idle time, shared by the cases of a describe. */
interface World {
  context: BrowserContext;
  page: Page;
  handle: string;
  projectId: string;
}

async function openWorld(browser: Browser, idleEndSeconds: number): Promise<World> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const { handle, projectId } = await signInAndCreateProject(page);
  await setIdle(page.request, projectId, idleEndSeconds);
  return { context, page, handle, projectId };
}

interface Started {
  runId: string;
  url: string;
  ticket: number;
}

/** A new ticket with a `/code-review` comment (plus fake pod flags): the run it starts. */
async function startRun(w: World, flags = ''): Promise<Started> {
  const runId = await commentOnNewTicket(w.page, w.handle, w.projectId, `/code-review ${flags}`.trim());
  const run = await runOf(w.page, runId);
  return {
    runId,
    url: `/o/${w.handle}/p/${w.projectId}/runs/${run.number}`,
    ticket: Number.parseInt((run.ticket?.ref ?? '').replace(/^#/, ''), 10),
  };
}

/** The server's idle deadline as epoch milliseconds, once the run has one. */
async function deadlineOf(page: Pick<Page, 'request'>, runId: string): Promise<number> {
  await expect
    .poll(async () => (await runOf(page, runId)).idleEndsAt, { timeout: 30_000, message: 'the run has a deadline' })
    .not.toBeNull();
  return Date.parse((await runOf(page, runId)).idleEndsAt ?? '');
}

/** Waits until `atMs` has passed, plus a margin for the worker to have acted on it. */
async function passTime(atMs: number, marginMs = 5_000): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, atMs - Date.now()) + marginMs));
}

/**
 * The run page in a new tab whose terminal socket never reaches the server, so it is open with no terminal attached. A
 * socket route cannot be removed again, so the describe's shared page is not used. The caller closes the tab.
 */
async function openWithoutTerminal(w: World, url: string): Promise<Page> {
  const tab = await w.context.newPage();
  await tab.routeWebSocket(/\/terminal(\?|$)/, () => undefined);
  await tab.goto(url);
  return tab;
}

async function connectTerminal(page: Page): Promise<void> {
  await expect(terminal(page)).toContainText('Fake Claude Code', { timeout: 30_000 });
}

/** Types one character (no Enter, so it starts no turn) and waits until the pod has it. */
async function typeCharacter(page: Page, runId: string, char: string): Promise<void> {
  await terminal(page).click();
  await page.keyboard.type(char);
  await expect.poll(() => podInput(runId), { timeout: 15_000 }).toContain(char);
}

/** The countdown on screen as seconds, or null while there is none. */
async function countdownSeconds(page: Page): Promise<number | null> {
  if ((await timer(page).count()) === 0) return null;
  const [minutes, seconds] = ((await timer(page).textContent()) ?? '').split(':').map(Number);
  return (minutes ?? 0) * 60 + (seconds ?? 0);
}

async function waitCountdownAtMost(page: Page, seconds: number): Promise<void> {
  await expect
    .poll(async () => (await countdownSeconds(page)) ?? Number.MAX_SAFE_INTEGER, { timeout: 90_000 })
    .toBeLessThanOrEqual(seconds);
}

async function waitCountdownAtLeast(page: Page, seconds: number): Promise<void> {
  await expect
    .poll(async () => (await countdownSeconds(page)) ?? -1, { timeout: 30_000 })
    .toBeGreaterThanOrEqual(seconds);
}

/** A line the runner would print, appended to the pod's log. */
async function printFromPod(runId: string, line: string): Promise<void> {
  await appendFile(`${FAKE_STATE_DIR}/kube/run-${runId}/log`, `${line}\n`);
}

const agentWorks = (runId: string) => printFromPod(runId, 'agentdesk: state working');
const agentAsks = (runId: string) =>
  printFromPod(
    runId,
    `agentdesk: state needs_input declared ${Buffer.from('Fake agent is waiting').toString('base64')}`,
  );

/** A `--fake-long-turn` run is working until this ends its first turn; the run then waits for an answer. */
async function endFirstTurn(page: Page, runId: string): Promise<void> {
  await expect.poll(async () => (await podLogLines(runId)).includes('agentdesk: state working')).toBe(true);
  await touchPodFile(runId, 'release-turn');
  await waitForStatus(page, runId, 'idle');
}

/** How often the agent has asked for input, from the run log. */
async function questionsAsked(page: Page, runId: string): Promise<number> {
  const log = RunLogResponse.parse(await ok(await page.request.get(`/api/runs/${runId}/log`), 200, 'run log'));
  return log.items.filter(
    (e) => e.type === 'lifecycle' && e.payload['kind'] === 'agent_state' && e.payload['state'] === 'needs_input',
  ).length;
}

/** Keep session through the API, waiting until the deadline has moved. */
async function keepByApi(page: Pick<Page, 'request'>, runId: string): Promise<void> {
  const before = await deadlineOf(page, runId);
  await ok(await page.request.post(`/api/runs/${runId}/session-extensions`), 202, 'keep session');
  await expect.poll(() => deadlineOf(page, runId), { timeout: 30_000 }).toBeGreaterThan(before);
}

/** Presses "Keep session" and waits until "Pauses at" shows a later time. */
async function pressKeep(page: Page): Promise<void> {
  const before = (await pausesAt(page).textContent()) ?? '';
  // "Pauses at" has second resolution: let a second pass so the new time differs.
  await page.waitForTimeout(2_000);
  await keep(page).click();
  await expect(pausesAt(page)).not.toHaveText(before, { timeout: 30_000 });
}

test.describe('project limits', () => {
  let org: PluginOrg;

  test.beforeEach(async ({ browser }) => {
    const pa = await asPlatformAdmin();
    try {
      org = await newPluginOrg(browser, pa);
    } finally {
      await pa.dispose();
    }
    await openLimits(org.page, org.handle, org.projectId);
  });
  test.afterEach(async () => {
    await org.close();
  });

  for (const [id, value, words] of [
    ['TC-1.1', '120', '2 minutes'],
    ['TC-1.2', '30', '30 seconds'],
    ['TC-1.3', '600', '10 minutes'],
  ] as const) {
    test(`${id}: an idle time of ${value} seconds is saved and shown after a reload`, async () => {
      await editLimits(org.page, 'live runs');
      await fillIdleSeconds(org.page, value);
      await saveAndReload(org.page);
      await expect(liveCard(org.page)).toContainText(words);
      expect((await projectOf(org.page.request, org.projectId)).idleEndSeconds).toBe(Number(value));
    });
  }

  for (const [id, value] of [
    ['TC-2.1', '29'],
    ['TC-2.2', '601'],
    ['TC-2.3', '45.5'],
  ] as const) {
    test(`${id}: an idle time of ${value} is refused with a field error and nothing is saved`, async () => {
      await editLimits(org.page, 'live runs');
      await expect(idleField(org.page)).toHaveValue('5');
      await fillIdleSeconds(org.page, value);
      await idleField(org.page).blur();
      await expect(org.page.getByText(IDLE_ERROR)).toBeVisible();
      await expect(idleField(org.page)).toHaveValue(value);
      await expect(saveButton(org.page)).toBeDisabled();
      expect((await projectOf(org.page.request, org.projectId)).idleEndSeconds).toBe(300);
    });
  }

  test('TC-3.1: a project that never set the idle time shows 5 minutes', async () => {
    await expect(liveCard(org.page)).toContainText('5 minutes');
    await editLimits(org.page, 'live runs');
    await expect(idleField(org.page)).toHaveValue('5');
    await expect(org.page.getByLabel('Pause after no activity unit', { exact: true })).toHaveValue('minutes');
  });

  test('TC-32.1: "Sessions to keep at most" is saved for its own project only', async () => {
    const { projectId: second } = await createBareProject(org.page);
    await editLimits(org.page, 'saved sessions');
    await expect(keptField(org.page)).toHaveValue('10');
    await keptField(org.page).fill('25');
    await saveAndReload(org.page);
    await expect(savedCard(org.page)).toContainText('at most 25 sessions');
    await openLimits(org.page, org.handle, second);
    await expect(savedCard(org.page)).toContainText('at most 10 sessions');
  });

  test('TC-32.2: "No limit" on the sessions to keep is saved as unlimited', async () => {
    await editLimits(org.page, 'saved sessions');
    await keptNoLimit(org.page).check();
    await saveAndReload(org.page);
    await expect(savedCard(org.page)).toContainText('no limit on the number');
    expect((await projectOf(org.page.request, org.projectId)).keptDoneSessionsMax).toBe(0);
  });

  for (const [id, value] of [
    ['TC-32.3', ''],
    ['TC-32.4', '-1'],
    ['TC-32.5', '2.5'],
  ] as const) {
    test(`${id}: "${value}" sessions to keep is refused with a field error and nothing is saved`, async () => {
      await editLimits(org.page, 'saved sessions');
      await expect(keptField(org.page)).toHaveValue('10');
      await keptField(org.page).fill(value);
      await keptField(org.page).blur();
      await expect(org.page.getByText(KEPT_ERROR)).toBeVisible();
      await expect(keptField(org.page)).toHaveAttribute('aria-invalid', 'true');
      await expect(saveButton(org.page)).toBeDisabled();
      expect((await projectOf(org.page.request, org.projectId)).keptDoneSessionsMax).toBe(10);
    });
  }

  test('TC-36.1: a project that never changed it pauses the run at the time limit', async () => {
    await expect(liveCard(org.page)).toContainText('then the run is paused');
    await editLimits(org.page, 'live runs');
    await expect(pauseTheRun(org.page)).toBeChecked();
  });

  test('TC-36.2: choosing "Keep going" persists', async () => {
    await editLimits(org.page, 'live runs');
    await keepGoing(org.page).check();
    await saveAndReload(org.page);
    await expect(liveCard(org.page)).toContainText('then a working run keeps going');
  });

  test('TC-36.3: going back from a saved "Keep going" persists', async () => {
    await editLimits(org.page, 'live runs');
    await keepGoing(org.page).check();
    await saveAndReload(org.page);
    await editLimits(org.page, 'live runs');
    await pauseTheRun(org.page).check();
    await saveAndReload(org.page);
    await expect(liveCard(org.page)).toContainText('then the run is paused');
  });
});

test.describe('idle time 30 seconds', () => {
  let w: World;

  test.beforeAll(async ({ browser }) => {
    w = await openWorld(browser, 30);
  });
  test.afterEach(async () => {
    await endLiveRuns(w.page);
  });
  test.afterAll(async () => {
    await w?.context.close();
  });

  test('TC-4.1: a waiting run with no terminal open shows Paused and offers Resume', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    const tab = await openWithoutTerminal(w, run.url);
    await expect(status(tab, 'Paused')).toBeVisible({ timeout: 90_000 });
    await expect(resumeButton(tab)).toBeVisible();
    await tab.close();
  });

  test('TC-5.1: a waiting run with an open terminal and nobody typing shows Paused and offers Resume', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    await w.page.goto(run.url);
    await connectTerminal(w.page);
    await expect(status(w.page, 'Paused')).toBeVisible({ timeout: 90_000 });
    await expect(resumeButton(w.page)).toBeVisible();
  });

  test('TC-6.1: a done run left alone shows Succeeded and offers Reopen', async () => {
    const run = await startRun(w, '--fake-done');
    await waitForStatus(w.page, run.runId, 'done');
    await waitForStatus(w.page, run.runId, 'succeeded', 90_000);
    await w.page.goto(run.url);
    await expect(status(w.page, 'Succeeded')).toBeVisible();
    await expect(reopenButton(w.page)).toBeEnabled();
  });

  test('TC-6.2: a done run with an open terminal and nobody typing shows Succeeded and offers Reopen', async () => {
    const run = await startRun(w, '--fake-done');
    await waitForStatus(w.page, run.runId, 'done');
    await w.page.goto(run.url);
    await connectTerminal(w.page);
    await expect(status(w.page, 'Succeeded')).toBeVisible({ timeout: 90_000 });
    await expect(reopenButton(w.page)).toBeEnabled();
  });

  test('TC-7.1: an idle reopened session ends as Succeeded with Reopen and never shows Paused', async () => {
    const run = await startRun(w, '--fake-done');
    await waitForStatus(w.page, run.runId, 'done');
    await ok(await w.page.request.post(`/api/runs/${run.runId}/finish`), 202, 'finish');
    await waitForStatus(w.page, run.runId, 'succeeded');
    await w.page.goto(run.url);
    await reopenButton(w.page).click();
    // The reopened session is live once the run shows done again.
    await waitForStatus(w.page, run.runId, 'done');
    await connectTerminal(w.page);

    const seen = new Set<string>();
    await expect
      .poll(
        async () => {
          const now = (await runOf(w.page, run.runId)).status;
          seen.add(now);
          return now;
        },
        { timeout: 90_000, intervals: [500] },
      )
      .toBe('succeeded');
    expect([...seen]).not.toContain('paused');
    await expect(status(w.page, 'Succeeded')).toBeVisible();
    await expect(reopenButton(w.page)).toBeEnabled();
  });

  test('TC-10.1: a working agent is not paused and shows no countdown', async () => {
    const run = await startRun(w, '--fake-long-turn');
    await waitForStatus(w.page, run.runId, 'running');
    await w.page.goto(run.url);
    await connectTerminal(w.page);
    await w.page.waitForTimeout(45_000);
    await expect(status(w.page, 'Running')).toBeVisible();
    await expect(timer(w.page)).toHaveCount(0);
    await expect(status(w.page, 'Paused')).toHaveCount(0);
  });

  test('TC-12.4: with an idle time under a minute the countdown shows straight away', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    await w.page.goto(run.url);
    await expect(w.page.getByText(/This run pauses in \d:\d\d/)).toBeVisible();
    expect(await countdownSeconds(w.page)).toBeLessThanOrEqual(30);
  });

  test('TC-14.1: after two presses in a row "Keep session" is disabled and says why', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    await w.page.goto(run.url);
    await pressKeep(w.page);
    await expect(keep(w.page)).toBeEnabled();
    await pressKeep(w.page);
    await expect(keep(w.page)).toBeDisabled();
    await expect(w.page.getByText(USED_UP)).toBeVisible();
  });

  test('TC-14.2: a third Keep session request answers 409 and the run pauses when the countdown ends', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    await keepByApi(w.page, run.runId);
    await keepByApi(w.page, run.runId);
    const deadline = await deadlineOf(w.page, run.runId);

    const third = await w.page.request.post(`/api/runs/${run.runId}/session-extensions`);
    expect(third.status(), await third.text()).toBe(409);
    expect(await deadlineOf(w.page, run.runId)).toBe(deadline);
    await waitForStatus(w.page, run.runId, 'paused', 90_000);
    await w.page.goto(run.url);
    await expect(status(w.page, 'Paused')).toBeVisible();
  });

  test('TC-21.2: a reply is delivered once a run that was typed into has paused', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    await w.page.goto(run.url);
    await connectTerminal(w.page);
    await typeCharacter(w.page, run.runId, 'z');
    await waitForStatus(w.page, run.runId, 'paused', 90_000);

    const reply = await commentOn(w.page, w.projectId, run.ticket, '/reply use option A');
    expect(reply.outcome).toBe('reply_delivered');
    await expect
      .poll(async () => (await runOf(w.page, run.runId)).status, { timeout: 90_000, intervals: [200, 500] })
      .not.toBe('paused');
    await expect(terminal(w.page)).toContainText('use option A', { timeout: 60_000 });
  });
});

test.describe('idle time 60 seconds', () => {
  let w: World;

  test.beforeAll(async ({ browser }) => {
    w = await openWorld(browser, 60);
  });
  test.afterEach(async () => {
    await endLiveRuns(w.page);
  });
  test.afterAll(async () => {
    await w?.context.close();
  });

  /** A waiting run with its page and terminal open. */
  async function waitingWithTerminal(flags = ''): Promise<Started> {
    const run = await startRun(w, flags);
    await waitForStatus(w.page, run.runId, flags.includes('--fake-done') ? 'done' : 'idle');
    await w.page.goto(run.url);
    await connectTerminal(w.page);
    return run;
  }

  for (const [id, kind, flags, label] of [
    ['TC-8.1', 'waiting', '', 'Needs you'],
    ['TC-8.2', 'done', '--fake-done', 'Done'],
  ] as const) {
    test(`${id}: typing in the terminal of a ${kind} run restarts the countdown`, async () => {
      const run = await waitingWithTerminal(flags);
      const earlier = await deadlineOf(w.page, run.runId);
      await waitCountdownAtMost(w.page, 30);
      await typeCharacter(w.page, run.runId, 'k');
      await waitCountdownAtLeast(w.page, 50);
      await passTime(earlier);
      await expect(status(w.page, label)).toBeVisible();
    });
  }

  test('TC-9.1: opening and closing a terminal does not move "Pauses at"', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    const page = await openWithoutTerminal(w, run.url);
    await expect(pausesAt(page)).toBeVisible();
    const noted = (await pausesAt(page).textContent()) ?? '';

    const withTerminal = await w.context.newPage();
    await withTerminal.goto(run.url);
    await connectTerminal(withTerminal);
    await page.waitForTimeout(3_000);
    await expect(pausesAt(page)).toHaveText(noted);
    await withTerminal.close();
    await page.waitForTimeout(3_000);
    await expect(pausesAt(page)).toHaveText(noted);
    await page.close();
  });

  test('TC-9.2: a visible tab with a terminal does not move "Pauses at", and the run pauses then', async () => {
    const run = await waitingWithTerminal();
    const deadline = await deadlineOf(w.page, run.runId);
    await expect(pausesAt(w.page)).toBeVisible();
    const noted = (await pausesAt(w.page).textContent()) ?? '';
    while (Date.now() < deadline - 3_000) {
      await expect(pausesAt(w.page)).toHaveText(noted);
      await w.page.waitForTimeout(2_000);
    }
    await expect(status(w.page, 'Paused')).toBeVisible({ timeout: 20_000 });
  });

  test('TC-9.3: terminal output with no agent work does not move "Pauses at"', async () => {
    const run = await waitingWithTerminal();
    await expect(pausesAt(w.page)).toBeVisible();
    const noted = (await pausesAt(w.page).textContent()) ?? '';
    await appendFile(`${FAKE_STATE_DIR}/kube/run-${run.runId}/pane`, 'late-output-marker\r\n');
    await expect(terminal(w.page)).toContainText('late-output-marker');
    await w.page.waitForTimeout(3_000);
    await expect(pausesAt(w.page)).toHaveText(noted);
  });

  test('TC-11.1: a ticket reply that keeps the agent working removes the countdown', async () => {
    const run = await startRun(w, '--fake-long-turn');
    await endFirstTurn(w.page, run.runId);
    await w.page.goto(run.url);
    await expect(timer(w.page)).toBeVisible();
    const earlier = await deadlineOf(w.page, run.runId);
    // `release-turn` ends every turn while it is there: removed, the reply's turn stays open (an agent still working).
    await rm(`${FAKE_STATE_DIR}/kube/run-${run.runId}/release-turn`);

    const reply = await commentOn(w.page, w.projectId, run.ticket, '/reply continue');
    expect(reply.outcome).toBe('reply_delivered');
    await expect(status(w.page, 'Running')).toBeVisible({ timeout: 60_000 });
    await expect(timer(w.page)).toHaveCount(0);
    await passTime(earlier);
    await expect(status(w.page, 'Running')).toBeVisible();
    await expect(status(w.page, 'Paused')).toHaveCount(0);
  });

  test('TC-11.2: an agent that goes back to work by itself removes the countdown', async () => {
    const run = await waitingWithTerminal();
    await expect(timer(w.page)).toBeVisible();
    const earlier = await deadlineOf(w.page, run.runId);

    await agentWorks(run.runId);
    await expect(status(w.page, 'Running')).toBeVisible({ timeout: 30_000 });
    await expect(timer(w.page)).toHaveCount(0);
    await passTime(earlier);
    await expect(status(w.page, 'Running')).toBeVisible();
    await expect(status(w.page, 'Paused')).toHaveCount(0);
  });

  test('TC-13.1: "Keep session" moves the pause one idle time from the press', async () => {
    const run = await waitingWithTerminal();
    const earlier = await deadlineOf(w.page, run.runId);
    await waitCountdownAtMost(w.page, 20);
    const before = (await pausesAt(w.page).textContent()) ?? '';

    const pressedAt = Date.now();
    await keep(w.page).click();
    await waitCountdownAtLeast(w.page, 50);
    await expect(pausesAt(w.page)).not.toHaveText(before);
    const [hours, minutes, seconds] = ((await pausesAt(w.page).textContent()) ?? '')
      .replace('Pauses at ', '')
      .split(':')
      .map(Number);
    const pressed = await w.page.evaluate((ms) => {
      const d = new Date(ms);
      return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
    }, pressedAt);
    const shown = (hours ?? 0) * 3600 + (minutes ?? 0) * 60 + (seconds ?? 0);
    const afterPress = (shown - pressed + 86_400) % 86_400;
    expect(afterPress).toBeGreaterThanOrEqual(58);
    expect(afterPress).toBeLessThanOrEqual(65);

    await passTime(earlier);
    await expect(status(w.page, 'Needs you')).toBeVisible();
  });

  /** A waiting run, already kept twice in a row, with its page and terminal open. */
  async function keptTwice(): Promise<Started> {
    const run = await waitingWithTerminal();
    await keepByApi(w.page, run.runId);
    await keepByApi(w.page, run.runId);
    await expect(keep(w.page)).toBeDisabled({ timeout: 30_000 });
    return run;
  }

  async function expectKeepAvailable(): Promise<void> {
    await expect(timer(w.page)).toBeVisible({ timeout: 30_000 });
    await expect(keep(w.page)).toBeEnabled({ timeout: 30_000 });
    await expect(w.page.getByText(USED_UP)).toHaveCount(0);
  }

  test('TC-15.1: typing makes "Keep session" available again', async () => {
    const run = await keptTwice();
    await typeCharacter(w.page, run.runId, 'k');
    await expectKeepAvailable();
  });

  test('TC-15.2: a ticket reply makes "Keep session" available again', async () => {
    const run = await keptTwice();
    const asked = await questionsAsked(w.page, run.runId);
    const reply = await commentOn(w.page, w.projectId, run.ticket, '/reply continue');
    expect(reply.outcome).toBe('reply_delivered');
    await expect.poll(() => questionsAsked(w.page, run.runId), { timeout: 90_000 }).toBeGreaterThan(asked);
    await waitForStatus(w.page, run.runId, 'idle');
    await expectKeepAvailable();
  });

  test('TC-15.3: the agent working again makes "Keep session" available again', async () => {
    const run = await keptTwice();
    await agentWorks(run.runId);
    await waitForStatus(w.page, run.runId, 'running', 30_000);
    await agentAsks(run.runId);
    await waitForStatus(w.page, run.runId, 'idle', 30_000);
    await expectKeepAvailable();
  });
});

test.describe('idle time 90 seconds', () => {
  let w: World;

  test.beforeAll(async ({ browser }) => {
    w = await openWorld(browser, 90);
  });
  test.afterAll(async () => {
    if (w) await endLiveRuns(w.page);
    await w?.context.close();
  });

  test('TC-12.3: the countdown appears in the last minute and counts down', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    await w.page.goto(run.url);
    await expect(status(w.page, 'Needs you')).toBeVisible();
    await expect(timer(w.page)).toHaveCount(0);

    await expect(w.page.getByText(/This run pauses in \d:\d\d/)).toBeVisible({ timeout: 45_000 });
    await expect(keep(w.page)).toBeVisible();
    const first = (await countdownSeconds(w.page)) ?? 0;
    expect(first).toBeLessThanOrEqual(60);
    await waitCountdownAtMost(w.page, first - 3);
  });
});

test.describe('idle time 300 seconds', () => {
  let w: World;

  test.beforeAll(async ({ browser }) => {
    w = await openWorld(browser, 300);
  });
  test.afterEach(async () => {
    await endLiveRuns(w.page);
  });
  test.afterAll(async () => {
    await w?.context.close();
  });

  test('TC-4.2: a waiting run is not paused before its idle time', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    const tab = await openWithoutTerminal(w, run.url);
    await tab.waitForTimeout(45_000);
    await expect(status(tab, 'Needs you')).toBeVisible();
    await expect(status(tab, 'Paused')).toHaveCount(0);
    await tab.close();
  });

  test('TC-9.4: a waiting run keeps the idle time it started with after the project setting changes', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    await setIdle(w.page.request, w.projectId, 30);
    try {
      await w.page.goto(run.url);
      await expect(w.page.getByText(/Pauses after 5 min without activity/).first()).toBeVisible({ timeout: 30_000 });
      expect((await runOf(w.page, run.runId)).idleEndSeconds).toBe(300);
    } finally {
      await setIdle(w.page.request, w.projectId, 300);
    }
  });

  test('TC-20.1: a ticket reply is delivered with a terminal open and nothing typed', async () => {
    const run = await startRun(w, '--fake-long-turn');
    await endFirstTurn(w.page, run.runId);
    await w.page.goto(run.url);
    await connectTerminal(w.page);

    const reply = await commentOn(w.page, w.projectId, run.ticket, '/reply use option A');
    expect(reply.outcome).toBe('reply_delivered');
    await expect(status(w.page, 'Running')).toBeVisible({ timeout: 90_000 });
    await expect(terminal(w.page)).toContainText('use option A', { timeout: 30_000 });
  });

  test('TC-20.2: typing before the agent started waiting does not block a reply', async () => {
    const run = await startRun(w, '--fake-long-turn');
    await waitForStatus(w.page, run.runId, 'running');
    await w.page.goto(run.url);
    await connectTerminal(w.page);
    await typeCharacter(w.page, run.runId, 'z');
    await w.page.waitForTimeout(2_000);
    await endFirstTurn(w.page, run.runId);

    const reply = await commentOn(w.page, w.projectId, run.ticket, '/reply use option A');
    expect(reply.outcome).toBe('reply_delivered');
    await expect(status(w.page, 'Running')).toBeVisible({ timeout: 90_000 });
    await expect(terminal(w.page)).toContainText('use option A', { timeout: 30_000 });
  });

  test('TC-21.1: a reply does not reach a live run that was typed into', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    await w.page.goto(run.url);
    await connectTerminal(w.page);
    await typeCharacter(w.page, run.runId, 'z');
    await w.page.waitForTimeout(2_000);

    const reply = await commentOn(w.page, w.projectId, run.ticket, '/reply use option A');
    expect(reply.outcome).not.toBe('reply_delivered');
    await w.page.waitForTimeout(10_000);
    await expect(status(w.page, 'Needs you')).toBeVisible();
    expect(await podInput(run.runId)).not.toContain('use option A');
    await typeCharacter(w.page, run.runId, 'q');
  });
});

test.describe('who can keep a session or change the settings', () => {
  let cast: Cast;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(480_000);
    cast = await buildCast(browser);
    await setIdle(cast.o.api, cast.p1, 30);
    await setIdle(cast.o.api, cast.p2, 30);
  });
  test.afterAll(async () => {
    if (cast) await disposeCast(cast);
  });

  /** A waiting run of `owner`, started by their `/rbac-run` comment on a new ticket. */
  async function castRun(owner: Actor, projectId: string, repoPath: string): Promise<{ runId: string; url: string }> {
    const ticketNumber = randomInt(100_000, 1_000_000_000);
    await ok(
      await owner.api.post('/dev/fake/tickets', {
        data: { repoPath, number: ticketNumber, kind: 'pr', title: `idle ${owner.handle}` },
      }),
      201,
      'fake ticket',
    );
    const comment = await postFakeComment(owner.api, {
      side: 'code',
      repoPath,
      ticketRef: String(ticketNumber),
      projectId,
      authorId: providerUserOf(owner).providerUserId,
      authorHandle: owner.handle,
      body: '/rbac-run',
    });
    expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();
    const runId = comment.runId ?? '';
    await waitForStatus({ request: owner.api }, runId, 'idle', 90_000);
    const run = await runOf({ request: owner.api }, runId);
    return { runId, url: `/o/${cast.slug}/p/${projectId}/runs/${run.number}` };
  }

  for (const [id, who, title] of [
    ['TC-16.1', 'b', 'a member on their own run'],
    ['TC-16.2', 'a', 'a project admin on a member’s run'],
    ['TC-16.3', 'o', 'an org owner on a member’s run'],
  ] as const) {
    test(`${id}: ${title} can Keep session`, async () => {
      const run = await castRun(cast.b, cast.p1, REPO_P1);
      const { page } = cast[who];
      await page.goto(run.url);
      await expect(keep(page)).toBeVisible();
      await pressKeep(page);
    });
  }

  for (const [id, who, title] of [
    ['TC-17.2', 'v', 'a viewer'],
    ['TC-17.3', 'c', 'another member of the project'],
  ] as const) {
    test(`${id}: ${title} sees the countdown without the button and the request answers 403`, async () => {
      const run = await castRun(cast.b, cast.p1, REPO_P1);
      const { page, api } = cast[who];
      await page.goto(run.url);
      await expect(timer(page)).toBeVisible();
      await expect(keep(page)).toHaveCount(0);
      const deadline = await deadlineOf({ request: cast.b.api }, run.runId);

      const res = await api.post(`/api/runs/${run.runId}/session-extensions`);
      expect(res.status(), await res.text()).toBe(403);
      expect(await deadlineOf({ request: cast.b.api }, run.runId)).toBe(deadline);
    });
  }

  for (const [id, who, title] of [
    ['TC-18.1', 'b', 'a project member'],
    ['TC-18.2', 'v', 'a viewer'],
  ] as const) {
    test(`${id}: ${title} cannot change the idle time, Auto requeue or the kept count`, async () => {
      const { page, api } = cast[who];
      const before = await projectOf(cast.o.api, cast.p1);
      // They hold no `agent:read` (ADR-0104), so the Limits address is the not-allowed page with none of the controls.
      await page.goto(limitsUrl(cast.slug, cast.p1));
      await expect(page.getByRole('heading', { name: "You don't have access" })).toBeVisible({ timeout: 30_000 });
      await expect(liveCard(page)).toHaveCount(0);
      await expect(page.getByRole('button', { name: /^Edit / })).toHaveCount(0);
      await expect(saveButton(page)).toHaveCount(0);

      const res = await api.patch(`/api/projects/${cast.p1}`, {
        data: { idleEndSeconds: 60, autoRequeue: true, keptDoneSessionsMax: 1 },
      });
      const body = await res.text();
      expect(res.status(), body).toBe(403);
      expect(body).toMatch(/not allowed for your role here/i);
      const after = await projectOf(cast.o.api, cast.p1);
      expect(after.idleEndSeconds).toBe(before.idleEndSeconds);
      expect(after.autoRequeue).toBe(before.autoRequeue);
      expect(after.keptDoneSessionsMax).toBe(before.keptDoneSessionsMax);
    });
  }

  /** `who` addresses the run and the settings of `projectId`: not found everywhere, and nothing changes. */
  async function expectNotFound(who: Page, projectId: string, run: { runId: string; url: string }): Promise<void> {
    const before = await projectOf(cast.o.api, projectId);
    const deadline = await deadlineOf({ request: cast.o.api }, run.runId);
    const extend = await who.request.post(`/api/runs/${run.runId}/session-extensions`);
    expect(extend.status(), await extend.text()).toBe(404);
    const patch = await who.request.patch(`/api/projects/${projectId}`, {
      data: { idleEndSeconds: 60, autoRequeue: true, keptDoneSessionsMax: 1 },
    });
    expect(patch.status(), await patch.text()).toBe(404);
    expect(await deadlineOf({ request: cast.o.api }, run.runId)).toBe(deadline);
    const after = await projectOf(cast.o.api, projectId);
    expect(after.idleEndSeconds).toBe(before.idleEndSeconds);
    expect(after.autoRequeue).toBe(before.autoRequeue);
    expect(after.keptDoneSessionsMax).toBe(before.keptDoneSessionsMax);

    await who.goto(run.url);
    await expect(who.getByRole('heading', { name: 'Page not found' })).toBeVisible({ timeout: 30_000 });
  }

  test('TC-19.1: an owner of another org gets not found for the run and the settings', async ({ browser }) => {
    // Signed in before the run starts, so the run is still waiting when they address it.
    const other = await newPluginOrg(browser, cast.pa);
    try {
      const run = await castRun(cast.b, cast.p1, REPO_P1);
      await expectNotFound(other.page, cast.p1, run);
    } finally {
      await other.close();
    }
  });

  test('TC-19.2: an admin of P1 only gets not found for a run and the settings of P2', async () => {
    const run = await castRun(cast.b, cast.p2, REPO_P2);
    await expectNotFound(cast.a.page, cast.p2, run);
  });
});

/* The time limit, endings, kept runs and requeue. */

/** The shortest run time limit a project can have. */
const LIMIT_MS = 60_000;
const SESSION_DELETED = 'Finished. The session was deleted and cannot be resumed.';

const finishRunButton = (page: Page) => runHeader(page).getByRole('button', { name: 'Finish run' });
const enabledReopen = (page: Page) => page.getByRole('button', { name: 'Reopen session', disabled: false });
const limitHeadline = (page: Page) =>
  page.getByText(/^Paused: reached the 1 min time limit\. Can be resumed for .+\.$/);
const overLimit = (page: Page) => page.getByText('over the 1 min limit');

async function patchProject(api: Page['request'], projectId: string, data: UpdateProjectRequest): Promise<void> {
  await ok(await api.patch(`/api/projects/${projectId}`, { data }), 200, `set ${Object.keys(data).join(', ')}`);
}

const statusOf = async (page: Page, runId: string): Promise<RunDto['status']> => (await runOf(page, runId)).status;

/** When the run's current pod started, which its time limit counts from. */
async function podStartOf(page: Page, runId: string): Promise<number> {
  const at = async () => {
    const run = await runOf(page, runId);
    return run.podStartedAt ?? run.startedAt;
  };
  await expect.poll(at, { timeout: 60_000, message: 'the run has a pod' }).not.toBeNull();
  return Date.parse((await at()) ?? '');
}

/** A run whose agent stays working. */
async function startWorking(w: World, flags = ''): Promise<Started> {
  const run = await startRun(w, `--fake-long-turn ${flags}`.trim());
  await waitForStatus(w.page, run.runId, 'running');
  return run;
}

type OverRun = Started & { startedMs: number };

/** A working run past its time limit that was given more time (the project's `Auto requeue` is on). */
async function startOverRun(w: World, flags = ''): Promise<OverRun> {
  const run = await startWorking(w, flags);
  const startedMs = await podStartOf(w.page, run.runId);
  await passTime(startedMs + LIMIT_MS, 8_000);
  expect(await statusOf(w.page, run.runId)).toBe('running');
  return { ...run, startedMs };
}

async function finishByApi(page: Page, runId: string): Promise<void> {
  await ok(await page.request.post(`/api/runs/${runId}/finish`), 202, 'finish');
  await waitForStatus(page, runId, 'succeeded', 90_000);
}

/** Every status the run shows from now until it reaches `target`. */
async function statusesUntil(page: Page, runId: string, target: RunDto['status'], timeout: number): Promise<string[]> {
  const seen = new Set<string>();
  await expect
    .poll(
      async () => {
        const now = await statusOf(page, runId);
        seen.add(now);
        return now;
      },
      { timeout, intervals: [500] },
    )
    .toBe(target);
  return [...seen];
}

/** The statuses the run log recorded, oldest first. */
async function loggedStatuses(page: Page, runId: string): Promise<string[]> {
  const log = RunLogResponse.parse(await ok(await page.request.get(`/api/runs/${runId}/log`), 200, 'run log'));
  return log.items.flatMap((e) => {
    const value = e.type === 'status' ? e.payload['status'] : undefined;
    return typeof value === 'string' ? [value] : [];
  });
}

/** Stop session on a running run: the button, then the confirmation. */
async function stopRunningRun(page: Page): Promise<void> {
  await runHeader(page).getByRole('button', { name: 'Stop session' }).click();
  await page.getByRole('dialog', { name: 'Stop the session?' }).getByRole('button', { name: 'Stop session' }).click();
}

/** Stop session on a waiting or done run, which asks for no confirmation. */
async function stopRestingRun(page: Page): Promise<void> {
  await runHeader(page).getByRole('button', { name: 'Stop session' }).click();
}

async function cancelByUi(page: Page): Promise<void> {
  await runHeader(page).getByRole('button', { name: 'Cancel run' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel run' }).click();
}

async function expectPaused(page: Page): Promise<void> {
  await expect(status(page, 'Paused')).toBeVisible({ timeout: 90_000 });
  await expect(resumeButton(page)).toBeVisible();
}

async function expectSucceededWithReopen(page: Page): Promise<void> {
  await expect(status(page, 'Succeeded')).toBeVisible({ timeout: 90_000 });
  await expect(enabledReopen(page)).toBeVisible();
}

async function expectNoWayBack(page: Page): Promise<void> {
  await expect(resumeButton(page)).toHaveCount(0);
  await expect(enabledReopen(page)).toHaveCount(0);
}

const workspaceOf = (runId: string) => `${FAKE_STATE_DIR}/kube/.volume-data/run-${runId}/workspace`;

/** A change on the run's disk that was never pushed. */
async function changeDisk(runId: string): Promise<void> {
  await mkdir(workspaceOf(runId), { recursive: true });
  await writeFile(`${workspaceOf(runId)}/unpushed.txt`, `unpushed ${runId}`);
}

async function expectSameDisk(runId: string): Promise<void> {
  expect(await readFile(`${workspaceOf(runId)}/unpushed.txt`, 'utf8')).toBe(`unpushed ${runId}`);
}

/** A waiting run with its terminal open, one line of conversation and an unpushed change. */
async function startWithWork(w: World): Promise<Started> {
  const run = await startRun(w);
  await waitForStatus(w.page, run.runId, 'idle');
  await w.page.goto(run.url);
  await connectTerminal(w.page);
  await terminal(w.page).click();
  await w.page.keyboard.type('remember-this-line');
  await w.page.keyboard.press('Enter');
  // The typed line starts a turn; wait until it has ended.
  await waitForStatus(w.page, run.runId, 'running', 30_000);
  await waitForStatus(w.page, run.runId, 'idle', 30_000);
  await changeDisk(run.runId);
  return run;
}

/** Comments on the run's ticket after the first `from`. */
async function commentsSince(page: Page, ticket: number, from = 0): Promise<string[]> {
  return (await postedComments(page))
    .filter((c) => c.ticketNumber === ticket)
    .slice(from)
    .map((c) => c.body);
}

/**
 * The one comment the ticket gets from the pause. Every comment since before it counts, except a waiting run's question
 * comment, which can arrive late.
 */
async function pausedComment(page: Page, run: Started): Promise<string> {
  const before = (await commentsSince(page, run.ticket)).length;
  const added = async () =>
    (await commentsSince(page, run.ticket, before)).filter((body) => !body.includes('is waiting for your answer.'));
  await waitForStatus(page, run.runId, 'paused', 120_000);
  await expect.poll(added, { timeout: 30_000 }).not.toEqual([]);
  await page.waitForTimeout(3_000);
  const posted = await added();
  expect(posted).toHaveLength(1);
  return posted[0] ?? '';
}

test.describe('the time limit', () => {
  test.describe.configure({ timeout: 360_000 });
  let w: World;

  test.beforeAll(async ({ browser }) => {
    w = await openWorld(browser, 300);
    await patchProject(w.page.request, w.projectId, { timeoutSeconds: LIMIT_MS / 1000 });
  });
  test.beforeEach(async () => {
    await patchProject(w.page.request, w.projectId, { autoRequeue: false });
  });
  test.afterEach(async () => {
    await endLiveRuns(w.page);
  });
  test.afterAll(async () => {
    await w?.context.close();
  });

  async function saveAutoRequeue(on: boolean): Promise<void> {
    await openLimits(w.page, w.handle, w.projectId);
    await editLimits(w.page, 'live runs');
    await (on ? keepGoing(w.page) : pauseTheRun(w.page)).check();
    await saveAndReload(w.page);
  }

  test('TC-22.1: a working run shows Paused because of the time limit and offers Resume and Finish', async () => {
    const run = await startWorking(w);
    await w.page.goto(run.url);
    await expect(limitHeadline(w.page)).toBeVisible({ timeout: 120_000 });
    await expect(w.page.getByText(/^Paused .+, at the run time limit$/)).toBeVisible();
    await expect(status(w.page, 'Paused')).toBeVisible();
    await expect(resumeButton(w.page)).toBeVisible();
    await expect(w.page.getByRole('button', { name: 'Finish', exact: true })).toBeVisible();
  });

  test('#718: a paused run keeps its 1 min limit after the project moves to 2 hours, also after Resume', async () => {
    const run = await startWorking(w);
    await w.page.goto(run.url);
    await expect(limitHeadline(w.page)).toBeVisible({ timeout: 120_000 });
    try {
      await patchProject(w.page.request, w.projectId, { timeoutSeconds: 7200 });
      await w.page.reload();
      await expect(limitHeadline(w.page)).toBeVisible({ timeout: 30_000 });
      expect((await runOf(w.page, run.runId)).timeoutSeconds).toBe(60);

      await resumeButton(w.page).click();
      await expect.poll(() => statusOf(w.page, run.runId), { timeout: 90_000 }).not.toBe('paused');
      // The resumed pod still has the old limit, so the run pauses at 1 minute again.
      await waitForStatus(w.page, run.runId, 'paused', 180_000);
      expect(await runOf(w.page, run.runId)).toMatchObject({ pauseReason: 'time_limit', timeoutSeconds: 60 });
      await expect(limitHeadline(w.page)).toBeVisible({ timeout: 30_000 });
    } finally {
      await patchProject(w.page.request, w.projectId, { timeoutSeconds: LIMIT_MS / 1000 });
    }
  });

  test('#718: Change time limit on a paused run leads to its note on Live runs, and back to the run', async () => {
    const run = await startWorking(w);
    await w.page.goto(run.url);
    await expect(limitHeadline(w.page)).toBeVisible({ timeout: 120_000 });
    const { number } = await runOf(w.page, run.runId);

    await w.page.getByRole('link', { name: 'Change time limit' }).click();
    await expect(w.page).toHaveURL(new RegExp(`tab=limits&run=${number}&from=paused$`));
    await expect(liveCard(w.page).getByText('Resume gives this run its old time limit again')).toBeInViewport({
      timeout: 30_000,
    });
    await expect(liveCard(w.page)).toContainText(
      'A new limit counts for runs created after you save. Keep going, if you choose it, works for this run too.',
    );
    await expect(w.page.getByRole('complementary', { name: 'Edit live runs' })).toHaveCount(0);

    await w.page.getByRole('link', { name: 'Back to the run' }).click();
    await expect(limitHeadline(w.page)).toBeVisible({ timeout: 30_000 });
  });

  test('TC-22.2: a waiting run shows Paused because of the time limit and offers Resume', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    await w.page.goto(run.url);
    await expect(limitHeadline(w.page)).toBeVisible({ timeout: 120_000 });
    await expect(resumeButton(w.page)).toBeVisible();
  });

  test('TC-22.3: with "Auto requeue" on, a waiting run is paused, not queued, and can be resumed', async () => {
    await patchProject(w.page.request, w.projectId, { autoRequeue: true });
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    expect(await statusesUntil(w.page, run.runId, 'paused', 120_000)).not.toContain('queued');
    await w.page.goto(run.url);
    await expect(limitHeadline(w.page)).toBeVisible();
    await resumeButton(w.page).click();
    await waitForStatus(w.page, run.runId, 'idle', 90_000);
  });

  test('TC-23.1: a done run at the time limit shows Succeeded with Reopen', async () => {
    const run = await startRun(w, '--fake-done');
    await waitForStatus(w.page, run.runId, 'done');
    const seen = await statusesUntil(w.page, run.runId, 'succeeded', 120_000);
    expect(seen).not.toContain('paused');
    expect(seen).not.toContain('timed_out');
    await w.page.goto(run.url);
    await expectSucceededWithReopen(w.page);
  });

  test('TC-24.1: a reopened session at the time limit shows Succeeded with Reopen', async () => {
    const run = await startRun(w, '--fake-done');
    await waitForStatus(w.page, run.runId, 'done');
    await finishByApi(w.page, run.runId);
    await w.page.goto(run.url);
    await enabledReopen(w.page).click();
    await waitForStatus(w.page, run.runId, 'done', 90_000);
    const startedMs = await podStartOf(w.page, run.runId);

    const seen = await statusesUntil(w.page, run.runId, 'succeeded', 120_000);
    expect(Date.now() - startedMs, 'the session was kept until the time limit').toBeGreaterThan(LIMIT_MS - 10_000);
    expect(seen).not.toContain('paused');
    expect(seen).not.toContain('timed_out');
    await expectSucceededWithReopen(w.page);
  });

  test('TC-37.1: with "Auto requeue" on and no run waiting, a working run keeps going over its limit', async () => {
    await patchProject(w.page.request, w.projectId, { autoRequeue: true });
    const run = await startWorking(w);
    await w.page.goto(run.url);
    await passTime((await podStartOf(w.page, run.runId)) + LIMIT_MS, 10_000);
    await expect(status(w.page, 'Running')).toBeVisible();
    await expect(overLimit(w.page)).toBeVisible();
    await expect(w.page.getByRole('progressbar', { name: '100% of run time limit used' })).toBeVisible();
  });

  test('TC-37.2: "Auto requeue" turned on after the run started applies at its limit', async () => {
    const run = await startWorking(w);
    const startedMs = await podStartOf(w.page, run.runId);
    await saveAutoRequeue(true);
    expect(Date.now(), 'saved before the limit').toBeLessThan(startedMs + LIMIT_MS);
    await passTime(startedMs + LIMIT_MS, 10_000);
    await w.page.goto(run.url);
    await expect(status(w.page, 'Running')).toBeVisible();
    await expect(overLimit(w.page)).toBeVisible();
  });

  test('TC-43.1: "Auto requeue" changed on a working run takes effect at its next limit hit, not before', async () => {
    const run = await startWorking(w);
    const startedMs = await podStartOf(w.page, run.runId);
    await saveAutoRequeue(true);
    await passTime(startedMs + LIMIT_MS, 8_000);
    expect(await statusOf(w.page, run.runId)).toBe('running');

    await saveAutoRequeue(false);
    await w.page.goto(run.url);
    await passTime(startedMs + 2 * LIMIT_MS - 10_000, 0);
    await expect(status(w.page, 'Running')).toBeVisible();
    await expect(status(w.page, 'Paused')).toHaveCount(0);
  });

  test('TC-45.1: the pause of a waiting run posts one comment naming the time limit, with the reply hint', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    const { number } = await runOf(w.page, run.runId);
    const posted = await pausedComment(w.page, run);
    expect(posted).toContain(
      `Agent Desk run #${number} is paused: the agent is waiting for an answer, and its pod was stopped at the 1 min time limit.`,
    );
    expect(posted).toContain('To answer, comment `/reply <your answer>` on this ticket.');
    expect(posted).toMatch(/Or resume it here: \S+/);
  });

  test('TC-45.2: the pause of a working run posts one comment naming the time limit, with no reply hint', async () => {
    const run = await startWorking(w);
    const { number } = await runOf(w.page, run.runId);
    const posted = await pausedComment(w.page, run);
    expect(posted).toContain(
      `Agent Desk run #${number} is paused: it reached the 1 min time limit before the agent finished.`,
    );
    expect(posted).toMatch(/Resume it here: \S+/);
    expect(posted).not.toContain('/reply');
  });

  test('TC-47.1: an extended run with "Auto requeue" turned off pauses at its next limit', async () => {
    await patchProject(w.page.request, w.projectId, { autoRequeue: true });
    const run = await startOverRun(w);
    await saveAutoRequeue(false);
    await w.page.goto(run.url);
    await passTime(run.startedMs + 2 * LIMIT_MS, 10_000);
    await w.page.waitForTimeout(30_000);
    await expect(limitHeadline(w.page)).toBeVisible();
    await expect(resumeButton(w.page)).toBeVisible();
    await expect(status(w.page, 'Queued')).toHaveCount(0);
    expect(await statusOf(w.page, run.runId)).toBe('paused');
  });

  test('TC-48.1: an extended run with "Auto requeue" on and no run waiting is extended again', async () => {
    await patchProject(w.page.request, w.projectId, { autoRequeue: true });
    const run = await startWorking(w);
    await passTime((await podStartOf(w.page, run.runId)) + 2 * LIMIT_MS, 10_000);
    await w.page.goto(run.url);
    await expect(status(w.page, 'Running')).toBeVisible();
    await expect(overLimit(w.page)).toBeVisible();
  });
});

test.describe('a run over its limit that stops working', () => {
  test.describe.configure({ timeout: 360_000 });
  let w: World;

  test.beforeAll(async ({ browser }) => {
    w = await openWorld(browser, 600);
    await patchProject(w.page.request, w.projectId, { timeoutSeconds: LIMIT_MS / 1000, autoRequeue: true });
  });
  test.afterEach(async () => {
    await endLiveRuns(w.page);
  });
  test.afterAll(async () => {
    await w?.context.close();
  });

  test('TC-40.1: when the agent waits for an answer the run shows Paused at once', async () => {
    const run = await startOverRun(w);
    await w.page.goto(run.url);
    await touchPodFile(run.runId, 'release-turn');
    await expect(status(w.page, 'Paused')).toBeVisible({ timeout: 30_000 });
    await expect(resumeButton(w.page)).toBeVisible();
    await expect(timer(w.page)).toHaveCount(0);
  });

  test('TC-40.2: when the agent declares done the run shows Succeeded with Reopen at once', async () => {
    const run = await startOverRun(w, '--fake-done');
    await w.page.goto(run.url);
    await touchPodFile(run.runId, 'release-turn');
    await expect(status(w.page, 'Succeeded')).toBeVisible({ timeout: 30_000 });
    await expect(enabledReopen(w.page)).toBeVisible();
  });
});

test.describe('requeue with limited capacity', () => {
  test.describe.configure({ timeout: 420_000 });

  /** One run's reservation. */
  const UNIT: RunnerSize = { cpuMillicores: 500, memoryMiB: 512 };
  const units = (n: number) => ({
    cpu: { guaranteed: 0, maximum: UNIT.cpuMillicores * n },
    memory: { guaranteed: 0, maximum: UNIT.memoryMiB * n },
  });

  let w: World;
  let orgId: string;
  const started: string[] = [];

  test.beforeAll(async ({ browser }) => {
    w = await openWorld(browser, 300);
    await setRunnerSize(w.page.request, w.projectId, UNIT);
    const pa = await asPlatformAdmin();
    try {
      orgId = await platformOrgIdBySlug(pa, w.handle);
    } finally {
      await pa.dispose();
    }
  });
  test.beforeEach(async () => {
    await patchProject(w.page.request, w.projectId, { timeoutSeconds: LIMIT_MS / 1000, autoRequeue: true });
  });
  test.afterEach(async () => {
    // A done run holds its pod too, so every started run is cancelled (an ended one answers 409).
    for (const runId of started.splice(0)) await w.page.request.post(`/api/runs/${runId}/cancel`).catch(() => null);
    await endLiveRuns(w.page);
  });
  test.afterAll(async () => {
    await w?.context.close();
  });

  /** The org can run `n` pods at once. */
  async function capacity(n: number): Promise<void> {
    const pa = await asPlatformAdmin();
    try {
      await seedOrgLimits(pa, orgId, units(n));
    } finally {
      await pa.dispose();
    }
  }

  async function track<T extends Started>(run: Promise<T>): Promise<T> {
    const made = await run;
    started.push(made.runId);
    return made;
  }

  async function expectQueued(runId: string): Promise<void> {
    await expect
      .poll(async () => (await runOf(w.page, runId)).waitReason, { timeout: 60_000, message: 'waits for a pod' })
      .not.toBeNull();
    expect(await statusOf(w.page, runId)).toBe('queued');
  }

  /** A run that has to wait for a pod. */
  async function startWaitingForPod(): Promise<Started> {
    const run = await track(startRun(w));
    await expectQueued(run.runId);
    return run;
  }

  /** The run got a pod and its first turn ended. */
  const expectStarted = (runId: string) => waitForStatus(w.page, runId, 'idle', 90_000);

  /** Lets B start and end; A must then stay as it ended, with no requeue. */
  async function expectNeverRequeued(a: Started, b: Started, end: RunDto['status']): Promise<void> {
    await expectStarted(b.runId);
    await finishByApi(w.page, b.runId);
    await w.page.waitForTimeout(20_000);
    expect(await statusOf(w.page, a.runId)).toBe(end);
    expect((await lifecycleTexts(w.page, a.runId)).filter((t) => /requeued/i.test(t))).toEqual([]);
  }

  test('TC-38.1: an over-run run releases its pod for a new run and shows Queued', async () => {
    await capacity(1);
    const a = await track(startOverRun(w));
    const { number } = await runOf(w.page, a.runId);
    const b = await track(startRun(w));
    await waitForStatus(w.page, a.runId, 'queued', 60_000);
    await expectStarted(b.runId);
    await w.page.goto(a.url);
    await expect(status(w.page, 'Queued')).toBeVisible();
    expect((await runOf(w.page, a.runId)).number).toBe(number);
    const listed = RunListResponse.parse(
      await ok(await w.page.request.get(`/api/projects/${w.projectId}/runs?pageSize=100`), 200, 'runs'),
    );
    expect(listed.items.filter((r) => r.ticket?.ref.replace(/^#/, '') === String(a.ticket))).toHaveLength(1);
  });

  test('TC-38.2: a run already queued gets the pod when the working run reaches its limit', async () => {
    await capacity(1);
    const a = await track(startWorking(w));
    const b = await startWaitingForPod();
    await passTime((await podStartOf(w.page, a.runId)) + LIMIT_MS, 0);
    await waitForStatus(w.page, a.runId, 'queued', 60_000);
    await expectStarted(b.runId);
    await w.page.goto(a.url);
    await expect(status(w.page, 'Queued')).toBeVisible();
  });

  /** A second project on dev/demo-2 with the rule `/e2e-run`; answers a function that starts a run of it. */
  async function secondProject(): Promise<{ id: string; start: () => Promise<string> }> {
    const owner = { api: w.page.request };
    const project = await createFakeProject(owner, { repoPath: REPO_P2, name: 'Second', triggerMode: 'webhook' });
    await setRunnerSize(owner.api, project.id, UNIT);
    const agent = AgentDto.parse(await ok(await owner.api.get(`/api/projects/${project.id}/agent`), 200, 'agent'));
    await ok(
      await owner.api.put(`/api/agents/${agent.id}/credential`, {
        data: { type: 'api_key', value: `sk-ant-e2e-${randomInt(100_000, 1_000_000_000)}` },
      }),
      200,
      'set credential',
    );
    RuleDto.parse(
      await ok(
        await owner.api.post(`/api/projects/${project.id}/rules`, {
          data: {
            trigger: { type: 'command', command: 'e2e-run', labelFilter: [], target: 'any' },
            enabled: true,
            kind: 'prompt',
            prompt: 'Reply with one short sentence.',
          },
        }),
        201,
        'create rule',
      ),
    );
    const start = async (): Promise<string> => {
      const ticketNumber = randomInt(100_000, 1_000_000_000);
      await ok(
        await owner.api.post('/dev/fake/tickets', {
          data: { repoPath: REPO_P2, number: ticketNumber, kind: 'pr', title: 'second project' },
        }),
        201,
        'fake ticket',
      );
      const author = await mappedAuthorOn(owner.api, project.id);
      const comment = CommentResult.parse(
        await ok(
          await owner.api.post('/dev/fake/comments', {
            data: {
              repoPath: REPO_P2,
              ticketNumber,
              body: '/e2e-run',
              deliver: 'webhook',
              projectId: project.id,
              author: author.providerLogin,
              authorId: author.providerUserId,
            },
          }),
          201,
          'fake comment',
        ),
      );
      expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();
      started.push(comment.runId ?? '');
      return comment.runId ?? '';
    };
    return { id: project.id, start };
  }

  test('TC-38.3: a run queued for another project’s own limit does not stop an over-run run', async () => {
    await capacity(3);
    const second = await secondProject();
    await seedProjectLimits(w.page.request, orgId, second.id, units(1));
    const a = await track(startOverRun(w));
    await expectStarted(await second.start());
    const b = await second.start();
    await expectQueued(b);
    await w.page.goto(a.url);
    await w.page.waitForTimeout(20_000);
    await expect(status(w.page, 'Running')).toBeVisible();
    await expect(status(w.page, 'Queued')).toHaveCount(0);
    await expectQueued(b);
  });

  test('TC-39.1: only the most recently over-run run stops for one waiting run', async () => {
    await capacity(2);
    const a = await track(startWorking(w));
    const b = await track(startWorking(w));
    await passTime((await podStartOf(w.page, b.runId)) + LIMIT_MS, 10_000);
    expect(await statusOf(w.page, a.runId)).toBe('running');
    expect(await statusOf(w.page, b.runId)).toBe('running');

    const c = await track(startRun(w));
    await waitForStatus(w.page, b.runId, 'queued', 60_000);
    await expectStarted(c.runId);
    await w.page.goto(b.url);
    await expect(status(w.page, 'Queued')).toBeVisible();
    await w.page.goto(a.url);
    await expect(status(w.page, 'Running')).toBeVisible();
  });

  test('TC-39.2: a requeued run takes the pod of an over-run run once that run passes another limit', async () => {
    await capacity(2);
    const a = await track(startWorking(w));
    const b = await track(startWorking(w));
    await passTime((await podStartOf(w.page, b.runId)) + LIMIT_MS, 10_000);
    // The new run keeps its pod: only A's later limit can give B one back.
    await patchProject(w.page.request, w.projectId, { timeoutSeconds: 3600 });
    const c = await track(startRun(w));
    await waitForStatus(w.page, b.runId, 'queued', 60_000);
    await expectStarted(c.runId);
    expect(await statusOf(w.page, a.runId)).toBe('running');

    await waitForStatus(w.page, a.runId, 'queued', 90_000);
    await waitForStatus(w.page, b.runId, 'running', 90_000);
    await w.page.goto(a.url);
    await expect(status(w.page, 'Queued')).toBeVisible();
  });

  test('TC-44.1: a requeued run whose pod finds no session stays Paused and can be resumed later', async () => {
    await capacity(1);
    const a = await track(startOverRun(w));
    const b = await track(startRun(w));
    await waitForStatus(w.page, a.runId, 'queued', 60_000);
    await expectStarted(b.runId);

    const marker = `${FAKE_STATE_DIR}/kube/.volume-data/run-${a.runId}/session-started`;
    const aside = `${FAKE_STATE_DIR}/kube/.volume-data/aside-${a.runId}`;
    await rename(marker, aside);
    try {
      await finishByApi(w.page, b.runId);
      await waitForStatus(w.page, a.runId, 'paused', 90_000);
      await w.page.goto(a.url);
      await expect(status(w.page, 'Paused')).toBeVisible();
      await expect(resumeButton(w.page)).toBeVisible();
    } finally {
      await rename(aside, marker);
    }

    await resumeButton(w.page).click();
    await expect.poll(() => statusOf(w.page, a.runId), { timeout: 90_000 }).toMatch(/^(idle|running)$/);
  });

  test('TC-41.1: a requeued run starts again with the same disk and conversation and works with no input', async () => {
    await capacity(1);
    const a = await track(startOverRun(w));
    await changeDisk(a.runId);
    const b = await track(startRun(w));
    await waitForStatus(w.page, a.runId, 'queued', 60_000);
    await expectStarted(b.runId);
    const replies = async () =>
      (await transcriptOf(w.page, a.runId)).filter((e) => /^Fake agent reply \d+$/.test(e.text)).length;
    expect(await replies(), 'the turn was cut before it ended').toBe(0);

    await finishByApi(w.page, b.runId);
    // A turn ends although nobody typed: the agent was told to carry on.
    await expect.poll(replies, { timeout: 90_000 }).toBeGreaterThan(0);
    expect(await readFile(`${FAKE_STATE_DIR}/kube/run-${a.runId}/pane`, 'utf8')).toContain(`${CONTINUE_PROMPT}\r\n`);
    await expectSameDisk(a.runId);
    await w.page.goto(a.url);
    await connectTerminal(w.page);
    await expect(terminal(w.page)).toContainText('--fake-long-turn');
  });

  test('TC-42.1: a run waiting at its limit pauses and is never queued or started again', async () => {
    await capacity(1);
    const a = await track(startRun(w));
    await waitForStatus(w.page, a.runId, 'idle');
    const b = await startWaitingForPod();
    await waitForStatus(w.page, a.runId, 'paused', 120_000);
    await expectNeverRequeued(a, b, 'paused');
    await w.page.goto(a.url);
    await expectPaused(w.page);
  });

  test('TC-42.2: a done run at its limit ends Succeeded and is never queued or started again', async () => {
    await capacity(1);
    const a = await track(startRun(w, '--fake-done'));
    await waitForStatus(w.page, a.runId, 'done');
    const b = await startWaitingForPod();
    await waitForStatus(w.page, a.runId, 'succeeded', 120_000);
    await expectNeverRequeued(a, b, 'succeeded');
    await w.page.goto(a.url);
    await expectSucceededWithReopen(w.page);
  });

  test('TC-42.3: a cancelled over-run run is never queued or started again', async () => {
    await capacity(1);
    const a = await track(startOverRun(w));
    await w.page.goto(a.url);
    await cancelByUi(w.page);
    await waitForStatus(w.page, a.runId, 'cancelled');
    const b = await track(startRun(w));
    await expectNeverRequeued(a, b, 'cancelled');
    await w.page.goto(a.url);
    await expect(status(w.page, 'Cancelled')).toBeVisible();
  });

  test('TC-42.4: an over-run run stopped by a person is paused and never queued or started again', async () => {
    await capacity(1);
    const a = await track(startOverRun(w));
    await w.page.goto(a.url);
    await stopRunningRun(w.page);
    await waitForStatus(w.page, a.runId, 'paused');
    const b = await track(startRun(w));
    await expectNeverRequeued(a, b, 'paused');
    await w.page.goto(a.url);
    await expectPaused(w.page);
  });

  test('TC-43.2: turning "Auto requeue" on has no effect before the run’s limit', async () => {
    await patchProject(w.page.request, w.projectId, { timeoutSeconds: 600, autoRequeue: false });
    await capacity(1);
    const a = await track(startWorking(w));
    const b = await startWaitingForPod();
    await openLimits(w.page, w.handle, w.projectId);
    await editLimits(w.page, 'live runs');
    await keepGoing(w.page).check();
    await saveAndReload(w.page);
    await w.page.waitForTimeout(30_000);
    expect(await statusOf(w.page, a.runId)).toBe('running');
    await expectQueued(b.runId);
  });

  test('TC-46.1: an automatic requeue posts no ticket comment and is in the run history', async () => {
    await capacity(1);
    const a = await track(startOverRun(w));
    await track(startRun(w));
    await waitForStatus(w.page, a.runId, 'queued', 60_000);
    await w.page.goto(a.url);
    await expect(status(w.page, 'Queued')).toBeVisible();
    await expect(w.page.getByText(/requeued automatically/i)).toBeVisible({ timeout: 30_000 });
    await w.page.waitForTimeout(5_000);
    expect((await commentsSince(w.page, a.ticket)).filter((body) => /is paused|time limit/.test(body))).toEqual([]);
  });

  test('TC-48.2: a waiting run does not wait for the over-run run’s next limit', async () => {
    await capacity(1);
    const a = await track(startOverRun(w));
    const b = await track(startRun(w));
    // Well before the second limit, two minutes after the pod started.
    await waitForStatus(w.page, a.runId, 'queued', Math.max(1_000, a.startedMs + 2 * LIMIT_MS - 10_000 - Date.now()));
    await expectStarted(b.runId);
    await w.page.goto(a.url);
    await expect(status(w.page, 'Queued')).toBeVisible();
  });
});

test.describe('how a run ends and what it keeps', () => {
  let w: World;

  test.beforeAll(async ({ browser }) => {
    w = await openWorld(browser, 300);
  });
  test.afterEach(async () => {
    await endLiveRuns(w.page);
  });
  test.afterAll(async () => {
    await w?.context.close();
  });

  /** A run of the given kind with its page open. */
  async function openRunIn(flags: string, at: RunDto['status']): Promise<Started> {
    const run = await startRun(w, flags);
    await waitForStatus(w.page, run.runId, at);
    await w.page.goto(run.url);
    return run;
  }

  test('TC-25.1: a run whose agent program exits normally shows Succeeded with Reopen', async () => {
    const run = await startRun(w, '--fake-exit-ok');
    await waitForStatus(w.page, run.runId, 'succeeded', 90_000);
    await w.page.goto(run.url);
    await expectSucceededWithReopen(w.page);
  });

  test('TC-26.1: "Finish run" on a waiting run shows Succeeded with Reopen', async () => {
    await openRunIn('', 'idle');
    await finishRunButton(w.page).click();
    await expectSucceededWithReopen(w.page);
  });

  test('TC-26.2: Finish on a paused run shows Succeeded with Reopen and no deleted-session line', async () => {
    await openRunIn('', 'idle');
    await stopRestingRun(w.page);
    await expectPaused(w.page);
    await w.page.getByRole('button', { name: 'Finish', exact: true }).click();
    await expectSucceededWithReopen(w.page);
    await expect(w.page.getByText(SESSION_DELETED)).toHaveCount(0);
  });

  test('TC-27.1: "Finish run" on a done run shows Succeeded with Reopen', async () => {
    await openRunIn('--fake-done', 'done');
    await finishRunButton(w.page).click();
    await expectSucceededWithReopen(w.page);
  });

  test('TC-28.1: a cancelled running run offers neither Resume nor Reopen', async () => {
    const run = await startWorking(w);
    await w.page.goto(run.url);
    await cancelByUi(w.page);
    await expect(status(w.page, 'Cancelled')).toBeVisible({ timeout: 30_000 });
    await expectNoWayBack(w.page);
  });

  test('TC-28.2: a cancelled paused run offers neither Resume nor Reopen', async () => {
    const run = await openRunIn('', 'idle');
    await stopRestingRun(w.page);
    await expectPaused(w.page);
    // A paused run's page has no Cancel button, so the cancel goes to the run's cancel route.
    await ok(await w.page.request.post(`/api/runs/${run.runId}/cancel`), 202, 'cancel');
    await expect(status(w.page, 'Cancelled')).toBeVisible({ timeout: 30_000 });
    await expectNoWayBack(w.page);
  });

  test('TC-29.1: a resumed run has the same unpushed change and conversation', async () => {
    const run = await startWithWork(w);
    await stopRestingRun(w.page);
    await expectPaused(w.page);
    await resumeButton(w.page).click();
    await waitForStatus(w.page, run.runId, 'idle', 90_000);
    await connectTerminal(w.page);
    await expect(terminal(w.page)).toContainText('remember-this-line');
    await expectSameDisk(run.runId);
  });

  test('TC-29.2: a reopened run has the same unpushed change and conversation', async () => {
    const run = await startWithWork(w);
    await finishRunButton(w.page).click();
    await expectSucceededWithReopen(w.page);
    await enabledReopen(w.page).click();
    await waitForStatus(w.page, run.runId, 'done', 90_000);
    await connectTerminal(w.page);
    await expect(terminal(w.page)).toContainText('remember-this-line');
    await expectSameDisk(run.runId);
  });

  test('TC-45.3: "Stop session" well within the time limit posts no time-limit comment', async () => {
    const run = await openRunIn('', 'idle');
    await stopRestingRun(w.page);
    await expectPaused(w.page);
    await w.page.waitForTimeout(5_000);
    expect((await commentsSince(w.page, run.ticket)).filter((body) => /time limit/.test(body))).toEqual([]);
  });

  test('TC-49.1: "Stop session" on a running run pauses it, and Resume brings the unpushed change back', async () => {
    const run = await startWorking(w);
    await w.page.goto(run.url);
    await changeDisk(run.runId);
    await stopRunningRun(w.page);
    await expectPaused(w.page);
    await resumeButton(w.page).click();
    await waitForStatus(w.page, run.runId, 'idle', 90_000);
    await expectSameDisk(run.runId);
  });

  test('TC-49.2: "Stop session" on a waiting run pauses it, and it does not restart by itself', async () => {
    const run = await openRunIn('', 'idle');
    await stopRestingRun(w.page);
    await expectPaused(w.page);
    await w.page.waitForTimeout(20_000);
    expect(await statusOf(w.page, run.runId)).toBe('paused');
  });

  test('TC-49.3: "Stop session" on a done run shows Paused and offers Resume', async () => {
    await openRunIn('--fake-done', 'done');
    await stopRestingRun(w.page);
    await expectPaused(w.page);
  });

  test('TC-50.1: a run whose pod is lost shows Paused and restarts by itself with the unpushed change', async () => {
    await patchProject(w.page.request, w.projectId, { autoResumeMax: 1 });
    const run = await startWorking(w);
    await w.page.goto(run.url);
    await changeDisk(run.runId);
    await touchPodFile(run.runId, 'hardkill');
    await waitForStatus(w.page, run.runId, 'idle', 90_000);
    expect(await loggedStatuses(w.page, run.runId)).toContain('paused');
    expect(await lifecycleTexts(w.page, run.runId)).toContainEqual(
      expect.stringMatching(/Resuming automatically, try 1 of 1\.$/),
    );
    await expect(status(w.page, 'Needs you')).toBeVisible();
    await expectSameDisk(run.runId);
  });

  test('TC-50.2: after the one automatic resume, a second lost pod leaves the run Paused', async () => {
    await patchProject(w.page.request, w.projectId, { autoResumeMax: 1 });
    const run = await startWorking(w);
    await touchPodFile(run.runId, 'hardkill');
    await waitForStatus(w.page, run.runId, 'idle', 90_000);
    await touchPodFile(run.runId, 'hardkill');
    await waitForStatus(w.page, run.runId, 'paused', 90_000);
    await w.page.goto(run.url);
    await expectPaused(w.page);
    await w.page.waitForTimeout(20_000);
    expect(await statusOf(w.page, run.runId)).toBe('paused');
  });

  test('TC-50.3: a done run whose pod is lost shows Succeeded with Reopen', async () => {
    const run = await startRun(w, '--fake-done');
    await waitForStatus(w.page, run.runId, 'done');
    await touchPodFile(run.runId, 'hardkill');
    await waitForStatus(w.page, run.runId, 'succeeded', 90_000);
    await w.page.goto(run.url);
    await expectSucceededWithReopen(w.page);
  });

  test('TC-28.3: a run that fails in setup offers neither Resume nor Reopen', async ({ browser }) => {
    // Its own project: the failing setup script would break every later run of a shared one.
    const own = await openWorld(browser, 300);
    try {
      const runnerId = await defaultRunnerId(own.page.request, own.projectId);
      const saved = SetupScriptDto.nullable().parse(
        await ok(await own.page.request.get(`/api/runners/${runnerId}/setup-script`), 200, 'setup script'),
      );
      await ok(
        await own.page.request.put(`/api/runners/${runnerId}/setup-script`, {
          data: { body: '#!/usr/bin/env bash\n# --fake-setup-fail\n', baseVersion: saved?.version ?? null },
        }),
        200,
        'save a failing setup script',
      );
      const run = await startRun(own);
      await waitForStatus(own.page, run.runId, 'failed', 90_000);
      await own.page.goto(run.url);
      await expect(runHeader(own.page).getByText(/\bfailed$/i)).toBeVisible();
      await expectNoWayBack(own.page);
    } finally {
      await own.context.close();
    }
  });
});

test.describe('done keep time 0', () => {
  let w: World;

  test.beforeAll(async ({ browser }) => {
    w = await openWorld(browser, 30);
    await patchProject(w.page.request, w.projectId, { doneKeepSeconds: 0 });
  });
  test.afterEach(async () => {
    await endLiveRuns(w.page);
  });
  test.afterAll(async () => {
    await w?.context.close();
  });

  test('TC-31.1: an idle done run shows Succeeded with the deleted-session line and no Reopen', async () => {
    const run = await startRun(w, '--fake-done');
    await waitForStatus(w.page, run.runId, 'done');
    await waitForStatus(w.page, run.runId, 'succeeded', 90_000);
    await w.page.goto(run.url);
    await expect(status(w.page, 'Succeeded')).toBeVisible();
    await expect(w.page.getByText(SESSION_DELETED)).toBeVisible();
    await expect(enabledReopen(w.page)).toHaveCount(0);
  });

  test('TC-31.2: "Finish run" on a waiting run shows Succeeded with no Reopen', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    await w.page.goto(run.url);
    await finishRunButton(w.page).click();
    await expect(status(w.page, 'Succeeded')).toBeVisible({ timeout: 90_000 });
    await expect(enabledReopen(w.page)).toHaveCount(0);
  });
});

test.describe('done keep time over', () => {
  let w: World;

  test.beforeAll(async ({ browser }) => {
    w = await openWorld(browser, 300);
    await patchProject(w.page.request, w.projectId, { doneKeepSeconds: 20 });
  });
  test.afterEach(async () => {
    await endLiveRuns(w.page);
  });
  test.afterAll(async () => {
    await w?.context.close();
  });

  test('TC-30.1: Reopen goes away when the keep time of a finished run is over', async () => {
    const run = await startRun(w, '--fake-done');
    await waitForStatus(w.page, run.runId, 'done');
    await finishByApi(w.page, run.runId);
    await w.page.goto(run.url);
    await expect(enabledReopen(w.page)).toBeVisible({ timeout: 30_000 });
    await expect(enabledReopen(w.page)).toHaveCount(0, { timeout: 90_000 });
    await w.page.reload();
    await expect(status(w.page, 'Succeeded')).toBeVisible();
    await expect(enabledReopen(w.page)).toHaveCount(0);
    expect((await w.page.request.post(`/api/runs/${run.runId}/reopen`)).ok()).toBe(false);
  });
});

test.describe('how many finished runs are kept', () => {
  test.describe.configure({ timeout: 360_000 });
  let w: World;

  // Every case counts kept runs, so each has its own project.
  test.beforeEach(async ({ browser }) => {
    w = await openWorld(browser, 30);
  });
  test.afterEach(async () => {
    await endLiveRuns(w.page);
    await w.context.close();
  });

  const keptMax = (n: number) => patchProject(w.page.request, w.projectId, { keptDoneSessionsMax: n });

  async function endSucceeded(): Promise<Started> {
    const run = await startRun(w, '--fake-done');
    await waitForStatus(w.page, run.runId, 'done');
    await finishByApi(w.page, run.runId);
    return run;
  }

  async function pausedRun(): Promise<Started> {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    await w.page.goto(run.url);
    await stopRestingRun(w.page);
    await waitForStatus(w.page, run.runId, 'paused');
    return run;
  }

  /** The run lost its kept session (the drop follows the newer run's end). */
  const waitDropped = (runId: string) =>
    expect
      .poll(async () => (await runOf(w.page, runId)).sessionExpiresAt, { timeout: 60_000, message: 'dropped' })
      .toBeNull();

  async function expectKept(run: Started): Promise<void> {
    await w.page.goto(run.url);
    await expectSucceededWithReopen(w.page);
  }

  async function expectDropped(run: Started): Promise<void> {
    await w.page.goto(run.url);
    await expect(status(w.page, 'Succeeded')).toBeVisible();
    await expect(enabledReopen(w.page)).toHaveCount(0);
  }

  test('TC-33.1: two finished runs within a count of 2 both offer Reopen', async () => {
    await keptMax(2);
    const a = await endSucceeded();
    const b = await endSucceeded();
    await w.page.waitForTimeout(5_000);
    await expectKept(a);
    await expectKept(b);
  });

  test('TC-33.2: a third finished run takes Reopen from the oldest', async () => {
    await keptMax(2);
    const a = await endSucceeded();
    const b = await endSucceeded();
    const c = await endSucceeded();
    await waitDropped(a.runId);
    await expectDropped(a);
    await expectKept(b);
    await expectKept(c);
  });

  test('TC-34.1: a count saved as 0 drops no finished run', async () => {
    await keptMax(1);
    await keptMax(0);
    const runs = [await endSucceeded(), await endSucceeded(), await endSucceeded()];
    await w.page.waitForTimeout(5_000);
    for (const run of runs) await expectKept(run);
  });

  test('TC-35.1: a paused run is not counted', async () => {
    await keptMax(1);
    const p = await pausedRun();
    const a = await endSucceeded();
    await w.page.waitForTimeout(5_000);
    await w.page.goto(p.url);
    await expectPaused(w.page);
    await expectKept(a);
  });

  test('TC-35.2: a paused run older than the dropped one is not dropped', async () => {
    await keptMax(1);
    const p = await pausedRun();
    const a = await endSucceeded();
    const b = await endSucceeded();
    await waitDropped(a.runId);
    await expectDropped(a);
    await expectKept(b);
    await w.page.goto(p.url);
    await expectPaused(w.page);
  });
});
