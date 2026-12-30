import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import type { BlockedSite, RunDto, RunEventDto, SetupTestDto } from '@agentdesk/contracts';
import { ids } from '../../src/mocks/dto/ids';
import { runnerFixtures } from '../../src/mocks/dto/runners';
import { RUNNERS_SCENARIO_KEY } from '../../src/mocks/msw/handlers';
import { blockedSitesRun, queuedRunFixtures, tooBigRunFixture } from '../../src/mocks/dto/runs';
import { INVOICER_API, ORG, answerJson, seedProjectSpace, type JsonAnswer } from './mock';

/*
 * What a run's network limit shows (run network access spec, ## E2E requirements): the Blocked sites list of the run
 * page (BR-29, BR-30, BR-46), "the network limit could not be set up" on a run (BR-39) and on a setup test (BR-47).
 * Mock env. Runs 54 (none blocked), 55 (two sites) and 56 (150 sites) of invoicer-api are fixtures (dto/runs.ts). The
 * mock cannot refuse a lock, so the refused runs and setup tests are stated here, as the API would answer them.
 *
 * The "#733" cases are those of the network phase profiles spec (BR-19 to BR-21): the phase that blocked each site. Their
 * runs (200 to 204) exist only in the mock scenario `network-profiles`.
 */
test.describe.configure({ timeout: 60_000 });
test.use({ timezoneId: 'UTC', locale: 'en-US', viewport: { width: 1440, height: 900 } });

const P = INVOICER_API;
const REASON = 'the network limit could not be set up';
const NOT_STARTED = `The setup test did not start: ${REASON}.`;

const runUrl = (number: number) => `/o/${ORG}/p/${P}/runs/${number}`;

const section = (page: Page): Locator =>
  page.locator('section').filter({ has: page.getByText('Blocked sites', { exact: true }) });
const sites = (page: Page): Locator => page.getByRole('list', { name: 'Blocked sites', exact: true });
const items = (page: Page): Locator => sites(page).getByRole('listitem');
const listBox = (page: Page): Locator => page.getByRole('region', { name: 'Blocked sites list' });
const pager = (page: Page): Locator => page.getByRole('navigation', { name: 'Blocked sites pages' });

/** Opens run `number` as `role` and waits for the run's heading. */
async function openRun(page: Page, number: number, role: 'projectAdmin' | 'member' | 'viewer' = 'projectAdmin') {
  await seedProjectSpace(page, { role });
  await page.goto(runUrl(number));
  await expect(page.getByRole('heading', { level: 1, name: new RegExp(`Run ${number}\\b`) })).toBeVisible();
}

/** `openRun` for the runs whose blocked sites name their phase. */
async function openPhasedRun(page: Page, number: number, role: 'projectAdmin' | 'member' | 'viewer' = 'projectAdmin') {
  await page.addInitScript((key) => sessionStorage.setItem(key, 'network-profiles'), RUNNERS_SCENARIO_KEY);
  await openRun(page, number, role);
}

/** Opens a run that exists only in this test: the run and its log, and its blocked sites when it has some. */
async function openStatedRun(
  page: Page,
  number: number,
  over: Partial<RunDto>,
  events: { ts: string; type: RunEventDto['type']; payload: Record<string, unknown> }[] = [],
  blocked: BlockedSite[] = [],
): Promise<void> {
  const run: RunDto = {
    ...tooBigRunFixture,
    id: ids.run(1, number),
    number,
    failureReason: null,
    failureCode: null,
    blockedSiteCount: blocked.length,
    ...over,
  };
  const answers: JsonAnswer[] = [
    { path: `^/api/projects/${P}/runs/${number}$`, body: run },
    { path: `^/api/runs/${run.id}$`, body: run },
    { path: `^/api/runs/${run.id}/log$`, body: { items: events.map((e, i) => ({ seq: i + 1, ...e })) } },
    {
      path: `^/api/runs/${run.id}/blocked-sites$`,
      body: { items: blocked, page: 1, pageSize: 20, total: blocked.length },
    },
  ];
  await answerJson(page, answers);
  await openRun(page, number);
}

test.describe('BR-29: the Blocked sites list of a run', () => {
  for (const role of ['member', 'viewer'] as const) {
    test(`TC-29.3: a ${role} sees every blocked site, with no link to the runner setting and no rule`, async ({
      page,
    }) => {
      await openRun(page, blockedSitesRun.few, role);
      await expect(section(page)).toBeVisible();
      await expect(items(page)).toHaveText(['example.com, some paths', 'other.example.com']);
      await expect(section(page).getByRole('link')).toHaveCount(0);
      await expect(page.locator('a[href*="tab=network"]')).toHaveCount(0);
      await expect(page.getByText('Allowed sites')).toHaveCount(0);
    });
  }

  test('TC-29.4: a run with no blocked sites has no "Blocked sites" section', async ({ page }) => {
    await openRun(page, blockedSitesRun.none);
    await expect(page.getByText('Blocked sites')).toHaveCount(0);
  });

  test('TC-29.5: the section starts expanded, "Hide" leaves the heading, count and "Show", and "Show" brings the list back', async ({
    page,
  }) => {
    await openRun(page, blockedSitesRun.few);
    await expect(items(page)).toHaveCount(2);

    await section(page).getByRole('button', { name: 'Hide' }).click();
    await expect(section(page).getByText('Blocked sites', { exact: true })).toBeVisible();
    await expect(section(page).getByText('2 sites')).toBeVisible();
    await expect(section(page).getByRole('button', { name: 'Show' })).toBeVisible();
    await expect(sites(page)).toBeHidden();
    await expect(listBox(page)).toBeHidden();

    await section(page).getByRole('button', { name: 'Show' }).click();
    await expect(items(page)).toHaveText(['example.com, some paths', 'other.example.com']);
  });

  test('TC-29.6: a requeued run shows "Blocked sites" with its list', async ({ page }) => {
    await openStatedRun(
      page,
      301,
      { ...queuedRunFixtures.project_full, id: ids.run(1, 301), number: 301, blockedSiteCount: 1 },
      [{ ts: '2026-11-12T14:30:00.000Z', type: 'lifecycle', payload: { kind: 'auto_requeue' } }],
      [{ host: 'blocked.example.com', kind: 'site', profiles: [{ profile: 'agent', kind: 'site' }] }],
    );
    await expect(section(page)).toBeVisible();
    await expect(items(page)).toHaveText(['blocked.example.com, Agent run']);
  });
});

test.describe('BR-46: a site blocked only on some paths', () => {
  test('TC-46.1: the list marks it "some paths", leaves the other unmarked and shows no path', async ({ page }) => {
    await openRun(page, blockedSitesRun.few);
    await expect(items(page)).toHaveText(['example.com, some paths', 'other.example.com']);
    await expect(sites(page)).not.toContainText('/');
  });
});

test.describe('#733 BR-20: each blocked site names its phase', () => {
  test('TC-20.1: a site blocked in setup reads "Setup" and one blocked in the agent phase "Agent run"', async ({
    page,
  }) => {
    await openPhasedRun(page, blockedSitesRun.phases);
    await expect(items(page)).toHaveText(['setup.example.com, Setup', 'agent.example.com, Agent run']);
  });

  test('TC-20.2: a site blocked in both phases is one entry naming both, with "some paths" on its phase', async ({
    page,
  }) => {
    await openPhasedRun(page, blockedSitesRun.both);
    await expect(items(page)).toHaveText(['example.com, Setup, Agent run (some paths)']);
  });

  test('TC-20.3: "some paths" marks only the phases it applies to, whether one, both or neither', async ({ page }) => {
    await openPhasedRun(page, blockedSitesRun.marks);
    await expect(items(page)).toHaveText([
      'a.example.com, Setup (some paths), Agent run',
      'b.example.com, Setup (some paths), Agent run (some paths)',
      'c.example.com, Setup, Agent run',
    ]);
  });

  test('TC-20.4: a site blocked on some paths in the agent phase only says so and shows no path', async ({ page }) => {
    await openPhasedRun(page, blockedSitesRun.agentPaths);
    await expect(items(page)).toHaveText(['example.com, Agent run (some paths)']);
    await expect(sites(page)).not.toContainText('/');
  });

  for (const role of ['member', 'viewer'] as const) {
    test(`TC-20.5: a ${role} sees each site with its phase, with no rule and no link to the runner setting`, async ({
      page,
    }) => {
      await openPhasedRun(page, blockedSitesRun.marks, role);
      await expect(items(page)).toHaveText([
        'a.example.com, Setup (some paths), Agent run',
        'b.example.com, Setup (some paths), Agent run (some paths)',
        'c.example.com, Setup, Agent run',
      ]);
      await expect(section(page).getByRole('link')).toHaveCount(0);
      await expect(page.locator('a[href*="tab=network"]')).toHaveCount(0);
      await expect(page.getByText('Allowed sites')).toHaveCount(0);
      await expect(sites(page)).not.toContainText('/');
    });
  }
});

test.describe('#733 BR-21: blocked sites from before the release', () => {
  test('TC-21.1: the sites are listed with no phase, keeping the "some paths" mark', async ({ page }) => {
    await openPhasedRun(page, blockedSitesRun.beforeProfiles);
    await expect(items(page)).toHaveText(['old.example.com', 'paths.example.com, some paths']);
    await expect(sites(page)).not.toContainText('/');
  });
});

/** The hosts of the pages from the one shown to the last in `direction`, one entry per row. */
async function walk(page: Page, direction: 'Next' | 'Previous'): Promise<string[]> {
  const step = pager(page).getByRole('button', { name: direction, exact: true });
  const hosts: string[] = [];
  for (;;) {
    await expect(items(page).first()).toBeVisible();
    const shown = await items(page).allTextContents();
    hosts.push(...shown);
    if (await step.isDisabled()) return hosts;
    await step.click();
    await expect(items(page).first()).not.toHaveText(shown[0] ?? '');
  }
}

test.describe('BR-30: many blocked sites', () => {
  const expected = Array.from({ length: 150 }, (_, i) => `s${i + 1}.example.com`).sort();

  test('TC-30.1: every one of 150 sites is in the pages exactly once, also after a reload', async ({ page }) => {
    await openRun(page, blockedSitesRun.many);
    await expect(section(page).getByText('150 sites')).toBeVisible();
    expect((await walk(page, 'Next')).sort()).toEqual(expected);

    // The reload keeps the last page in the address, so the second pass goes back from it.
    await page.reload();
    await expect(section(page).getByText('150 sites')).toBeVisible();
    await expect(pager(page).getByRole('button', { name: 'Next', exact: true })).toBeDisabled();
    expect((await walk(page, 'Previous')).sort()).toEqual(expected);
  });

  test('TC-30.2: the last site of a page is reached by scrolling inside a list at most 220px high, pages below it', async ({
    page,
  }) => {
    await openRun(page, blockedSitesRun.many);
    await expect(items(page).first()).toBeVisible();
    // The page does not fit: without the scroll below the last site is out of the list's view.
    expect(await listBox(page).evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await listBox(page).hover();
    await page.mouse.wheel(0, 1000);
    // 1px of slack: the browser rounds the scroll figures of a list laid out on fractional pixels.
    await expect
      .poll(() => listBox(page).evaluate((el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 1))
      .toBe(true);

    // Read in one go: the panel around the list may still be scrolling, which would move boxes read one by one.
    const box = await section(page).evaluate((el) => {
      const rect = (selector: string) => el.querySelector(selector)?.getBoundingClientRect();
      const list = rect('[aria-label="Blocked sites list"]');
      const last = rect('[aria-label="Blocked sites list"] li:last-child');
      const pages = rect('nav[aria-label="Blocked sites pages"]');
      if (!list || !last || !pages) throw new Error('the list, its last site and the pages must be there');
      return {
        height: list.height,
        aboveList: list.top - last.top,
        belowList: last.bottom - list.bottom,
        pagesBelowList: pages.top - list.bottom,
      };
    });
    expect(box.height).toBeLessThanOrEqual(220);
    expect(box.aboveList).toBeLessThanOrEqual(1);
    expect(box.belowList).toBeLessThanOrEqual(1);
    expect(box.pagesBelowList).toBeGreaterThanOrEqual(-1);
    await expect(items(page).last()).toBeInViewport();
  });
});

// The cases that also carry a TC-19 id are #733's BR-19: a limit of either profile that cannot be put in place.
test.describe('BR-39: a limit that cannot be put in place, on the run page', () => {
  const at = (seconds: number) => new Date(Date.parse('2026-11-12T14:20:00.000Z') + seconds * 1000).toISOString();
  const resumeFailed = (reason: string) => ({
    ts: at(600),
    type: 'lifecycle' as const,
    payload: { kind: 'resume_failed', reason },
  });
  const paused: Partial<RunDto> = {
    status: 'paused',
    finishedAt: null,
    pausedAt: at(300),
    pauseReason: 'idle_timeout',
    sessionExpiresAt: '2099-01-01T00:00:00.000Z',
  };

  test('TC-39.1, #733 TC-19.1: a refused new run reads "Failed after 3s: ..." with "The agent did not start."', async ({
    page,
  }) => {
    await openStatedRun(page, 310, {
      status: 'failed',
      failureReason: REASON,
      failureStage: null,
      exitCode: null,
      startedAt: null,
      podStartedAt: null,
      queuedAt: at(0),
      finishedAt: at(3),
    });
    await expect(page.getByText(`Failed after 3s: ${REASON}`)).toBeVisible();
    await expect(page.getByText('The agent did not start.')).toBeVisible();
  });

  test('TC-39.2, #733 TC-19.2: a refused resume leaves the run paused with "Resume failed: ..."', async ({ page }) => {
    await openStatedRun(page, 311, paused, [resumeFailed(REASON)]);
    await expect(page.getByRole('main').getByText('Paused', { exact: true }).first()).toBeVisible();
    await expect(page.getByText(`Resume failed: ${REASON}`)).toBeVisible();
  });

  test('TC-39.3: a requeued run out of tries is paused and says the limit could not be set up', async ({ page }) => {
    await openStatedRun(page, 312, { ...paused, pauseReason: 'time_limit' }, [
      { ts: at(400), type: 'lifecycle', payload: { kind: 'auto_requeue' } },
      resumeFailed(REASON),
      { ts: at(601), type: 'lifecycle', payload: { kind: 'auto_resume_gave_up', tries: 3 } },
    ]);
    await expect(page.getByRole('main').getByText('Paused', { exact: true }).first()).toBeVisible();
    await expect(page.getByText(REASON)).toBeVisible();
  });

  test('TC-39.4: a refused reopen leaves the run finished and says the limit could not be set up', async ({ page }) => {
    await openStatedRun(
      page,
      313,
      { status: 'succeeded', finishedAt: at(300), sessionExpiresAt: '2099-01-01T00:00:00.000Z' },
      [resumeFailed(REASON)],
    );
    await expect(page.getByRole('main').getByText('Succeeded', { exact: true }).first()).toBeVisible();
    await expect(page.getByText(REASON)).toBeVisible();
  });

  test('TC-39.5, #733 TC-19.3: a resume that failed for another reason does not mention the network limit', async ({
    page,
  }) => {
    await openStatedRun(page, 314, paused, [resumeFailed('the pod could not start')]);
    // The other reason is shown, so the failure banner is there to be read.
    await expect(page.getByText('Resume failed: the pod could not start')).toBeVisible();
    await expect(page.getByText(REASON)).toHaveCount(0);
  });
});

const NIGHTLY = runnerFixtures.find((r) => r.name === 'Nightly dependency check');

/** An ended, failed setup test of invoicer-api. */
const failedTest = (runnerId: string, exitCode: number | null): SetupTestDto => ({
  id: 'a9400000-0000-4000-8000-000000000900',
  projectId: P,
  runnerId,
  status: 'failed',
  agent: null,
  scriptSha256: '9'.repeat(64),
  matchesCurrentScript: true,
  checkoutSha: null,
  plugins: { installed: [], skipped: [], failed: [] },
  exitCode,
  startedBy: 'kim-hale',
  createdAt: '2026-11-10T09:00:00.000Z',
  finishedAt: '2026-11-10T09:00:03.000Z',
  endedAt: '2026-11-10T09:00:03.000Z',
});

const lifecycle = (payloads: Record<string, unknown>[]): RunEventDto[] =>
  payloads.map((payload, i) => ({ seq: i + 1, ts: '2026-11-10T09:00:02.000Z', type: 'lifecycle', payload }));

/** What the worker stores for a test whose pod could not be locked: one line, and no script output. */
const refusedLog = lifecycle([{ kind: 'setup_output', text: NOT_STARTED, truncated: false }]);

/**
 * Makes `latest` the newest setup test of every runner and project, with `events` as its log, in every tab of the
 * context (onboarding opens the log in a new one). The log comes over an EventSource, which `answerJson` does not reach.
 */
async function answerSetupTest(context: BrowserContext, latest: SetupTestDto, events: RunEventDto[]): Promise<void> {
  await context.addInitScript(
    ({ latest, events }) => {
      const fetchOriginal = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
        if (!/^\/api\/(projects|runners)\/[^/]+\/setup-tests\/latest$/.test(url.pathname)) {
          return fetchOriginal(input, init);
        }
        return new Response(JSON.stringify(latest), { headers: { 'content-type': 'application/json' } });
      };
      const Native = window.EventSource;
      const Stated = function (url: string, init?: EventSourceInit) {
        if (new URL(url, window.location.href).pathname !== `/api/setup-tests/${latest.id}/events`) {
          return new Native(url, init);
        }
        const source = Object.assign(new EventTarget(), { readyState: 1, close: () => undefined });
        // As the API streams an ended test: its status, then the stored lines.
        setTimeout(() => {
          source.dispatchEvent(new Event('open'));
          source.dispatchEvent(new MessageEvent('status', { data: JSON.stringify(latest) }));
          for (const e of events) source.dispatchEvent(new MessageEvent('event', { data: JSON.stringify(e) }));
        }, 0);
        return source;
      };
      // The stand-in has only what useSetupTest calls, so it is not a whole EventSource.
      window.EventSource = Object.assign(Stated, { CONNECTING: 0, OPEN: 1, CLOSED: 2 }) as unknown as typeof Native;
    },
    { latest, events },
  );
}

const testLog = (page: Page): Locator => page.getByRole('log', { name: 'Test workspace terminal' });

/** Opens the Setup script tab of the Nightly runner, whose last setup test is `latest` with `events`. */
async function openScriptTab(page: Page, exitCode: number | null, events: RunEventDto[]): Promise<void> {
  if (!NIGHTLY) throw new Error('no Nightly dependency check runner fixture');
  await answerSetupTest(page.context(), failedTest(NIGHTLY.id, exitCode), events);
  await page.goto(`/o/${ORG}/p/${P}/desk/runners?runner=${NIGHTLY.id}&tab=script`);
  await expect(page.getByText('Last test failed')).toBeVisible();
  await page.getByRole('button', { name: 'View log' }).click();
}

test.describe('BR-47: a setup test that cannot be limited', () => {
  test('TC-47.1: the Setup script tab shows "Last test failed", and its log has the reason and no script output', async ({
    page,
  }) => {
    await seedProjectSpace(page, { role: 'projectAdmin' });
    await openScriptTab(page, null, refusedLog);
    await expect(testLog(page)).toHaveText(NOT_STARTED);
  });

  test('TC-47.2: onboarding shows "Setup failed", and its log has the reason', async ({ page, context }) => {
    if (!NIGHTLY) throw new Error('no Nightly dependency check runner fixture');
    await answerSetupTest(context, failedTest(NIGHTLY.id, null), refusedLog);
    await page.goto(`/o/${ORG}/projects/new/setup?project=${P}`);
    await expect(page.getByRole('heading', { name: 'Prepare the workspace', level: 1 })).toBeVisible();
    await expect(page.getByText('Setup failed', { exact: true })).toBeVisible();

    // The log opens in a new tab, on the runner's Setup script tab, so the step stays open.
    const opened = context.waitForEvent('page');
    await page.getByRole('button', { name: 'View log' }).click();
    const log = await opened;
    await log.getByRole('button', { name: 'View log' }).click();
    await expect(testLog(log)).toHaveText(NOT_STARTED);
  });

  test('TC-47.3: a setup test that failed in its own script does not mention the network limit', async ({ page }) => {
    await seedProjectSpace(page, { role: 'projectAdmin' });
    await openScriptTab(
      page,
      1,
      lifecycle([
        { kind: 'setup_output', text: 'error: restore failed\n', truncated: false },
        { kind: 'setup_failed', text: 'agentdesk: setup failed exit=1', exitCode: 1 },
      ]),
    );
    await expect(testLog(page)).toContainText('error: restore failed');
    await expect(testLog(page)).not.toContainText(REASON);
  });
});
