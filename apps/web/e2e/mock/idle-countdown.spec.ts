import { expect, test, type Page } from '@playwright/test';
import { IDLE_RUN, INVOICER_API, ORG, STOP_DONE_RUN, seedOnboarding } from './mock';

/*
 * The last-minute countdown on the run page (BR-12, BR-14, BR-17). The deadline is the mock server's `idleEndsAt`, and
 * each test sets the browser clock a known time before it: run 62 (waiting, 300 s idle time) pauses at 14:16:00 on
 * 2026-11-12, run 74 (done) closes at 14:24:00 on 2026-11-19 (src/mocks/dto).
 */
test.use({ timezoneId: 'UTC', locale: 'en-US' });
test.describe.configure({ timeout: 60_000 });

const WAITING_DEADLINE = Date.parse('2026-11-12T14:16:00.000Z');
const DONE_DEADLINE = Date.parse('2026-11-19T14:24:00.000Z');

const runUrl = (number: number, org = ORG) => `/o/${org}/p/${INVOICER_API}/runs/${number}`;
const timer = (page: Page) => page.getByRole('main').getByRole('timer');
const keep = (page: Page) => page.getByRole('button', { name: 'Keep session' });
const usedUp = (page: Page) => page.getByText('Kept twice in a row. Type in the terminal to keep the session.');

/** Opens a run with the clock running from `secondsLeft` before its deadline. */
async function open(page: Page, url: string, deadline: number, secondsLeft: number): Promise<void> {
  await page.clock.install({ time: new Date(deadline - secondsLeft * 1000) });
  await page.goto(url);
}

test('TC-12.1: no countdown at 61 seconds left, "This run pauses in 1:00" with Keep session at 60', async ({
  page,
}) => {
  // The clock is held 61 s before the deadline and moved only in small steps while the page loads.
  await page.clock.install({ time: new Date(WAITING_DEADLINE - 70_000) });
  await page.clock.pauseAt(new Date(WAITING_DEADLINE - 61_000));
  await page.goto(runUrl(IDLE_RUN));
  const banner = page.getByText('The agent is waiting for your answer');
  await expect(async () => {
    await page.clock.runFor(10);
    await expect(banner).toBeVisible({ timeout: 100 });
  }).toPass({ timeout: 30_000 });
  await expect(timer(page)).toHaveCount(0);
  await expect(keep(page)).toHaveCount(0);

  await page.clock.runFor(1_000);
  await expect(page.getByText('This run pauses in 1:00')).toBeVisible();
  await expect(keep(page)).toBeVisible();
});

test('TC-12.2: a done run with 42 seconds left says the session closes and keeps the files', async ({ page }) => {
  // The clock is held 42 s before the deadline and moved only in small steps while the page loads.
  await page.clock.install({ time: new Date(DONE_DEADLINE - 50_000) });
  await page.clock.pauseAt(new Date(DONE_DEADLINE - 42_000));
  await page.goto(runUrl(STOP_DONE_RUN));
  await expect(async () => {
    await page.clock.runFor(10);
    await expect(page.getByText('This session closes in 0:42', { exact: true })).toBeVisible({ timeout: 100 });
  }).toPass({ timeout: 30_000 });
  await expect(
    page.getByText(
      'Files are kept and the run can be reopened. Type in the terminal or press Keep session to keep it going.',
    ),
  ).toBeVisible();
});

test('TC-14.3: with no Keep session uses left the button is disabled and says why', async ({ page }) => {
  await open(page, runUrl(IDLE_RUN), WAITING_DEADLINE, 42);
  // Use both keeps: each moves the deadline 300 s on, so the next countdown is run up to.
  for (let used = 0; used < 2; used += 1) {
    await keep(page).click();
    await expect(timer(page)).toHaveCount(0);
    await page.clock.runFor('04:20');
  }
  await expect(timer(page)).toBeVisible();
  await expect(keep(page)).toBeDisabled();
  await expect(usedUp(page)).toBeVisible();
});

test('TC-17.1: a viewer sees the countdown without Keep session or the used-up hint', async ({ page }) => {
  await seedOnboarding(page, 'viewer');
  await open(page, runUrl(IDLE_RUN, 'acme'), WAITING_DEADLINE, 42);
  await expect(timer(page)).toBeVisible();
  await expect(keep(page)).toHaveCount(0);
  await expect(usedUp(page)).toHaveCount(0);
});
