import { readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { expect, test } from '@playwright/test';
import { API, cancelRun, commentOnNewTicket, endLiveRuns, projectFor, runOf, signInAs, waitForStatus } from './helpers';

/*
 * Local end-to-end for the credential broker outage (ADR-0107, ADR-0109: BR-8, TC-8.1 to TC-8.3). A run that would
 * start while the broker is unhealthy stays queued with the wait reason `broker_unavailable`, and starts by itself once
 * the broker is back. TC-8.1 starts from "a project ready to run; the credential broker is stopped". A project's setup
 * test cannot pass while the broker is down, so the project is prepared first, with the broker healthy. The phases run
 * in this order on one stack, like TC-25.4 of resources-over-allocated.spec.ts:
 *   prepare (`-g "TC-8\.1 prepare"`), the broker is healthy: a project is created and its setup finished (the shared
 *     helper of every local spec); a prepared-project file records it. No setup is walked after this point.
 *   stop the broker (`process-compose process stop broker`, or `kill` the pid in runner-stack's broker.pid).
 *   phase 1 (`-g "TC-8\.1:"`), the broker is stopped: a run is started on the prepared project and left queued; a state
 *     file records it.
 *   start the broker again (`process-compose process start broker`).
 *   phase 2 (TC-8.2), the broker is healthy again: the run leaves queued by itself. Run it right after phase 1.
 *   TC-8.3 runs on a stack with a healthy broker.
 * Phase 1 and 2 skip on the other kind of stack. To prove TC-8.1 and TC-8.2, run phase 1 with
 * `E2E_REQUIRE_BROKER_OUTAGE=1` and phase 2 with `E2E_REQUIRE_BROKER_RESTORED=1`: then the case fails instead of
 * skipping when the broker is on the wrong side or an earlier phase left no state (docs/runbooks/tests-and-e2e.md
 * section 3a).
 */
test.describe.configure({ timeout: 300_000, mode: 'serial' });

const STATE = join(tmpdir(), 'agentdesk-e2e-broker-outage.json');
const PREPARED = join(tmpdir(), 'agentdesk-e2e-broker-outage-project.json');
const HEALTH_URL = process.env['BROKER_HEALTH_URL'] ?? 'http://127.0.0.1:3129/healthz';
const REQUIRE_OUTAGE = process.env['E2E_REQUIRE_BROKER_OUTAGE'] === '1';
const REQUIRE_RESTORED = process.env['E2E_REQUIRE_BROKER_RESTORED'] === '1';

const NOTE = 'Blocked: the credential broker is unavailable';
const BODY = 'No run can start until the credential broker is back. This run starts by itself then.';
const HINT = 'Ask your operator to check the credential broker.';
const NOTICE = 'Waiting for the credential broker';

const SavedSchema = z.object({
  handle: z.string().min(1),
  projectId: z.uuid(),
  runId: z.uuid(),
  runNumber: z.number().int(),
});
type Saved = z.infer<typeof SavedSchema>;

const PreparedSchema = z.object({ handle: z.string().min(1), projectId: z.uuid() });
type Prepared = z.infer<typeof PreparedSchema>;

async function readPrepared(): Promise<Prepared | null> {
  const text = await readFile(PREPARED, 'utf8').catch(() => null);
  if (text === null) return null;
  try {
    const parsed = PreparedSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function readState(): Promise<Saved | null> {
  const text = await readFile(STATE, 'utf8').catch(() => null);
  if (text === null) return null;
  try {
    const parsed = SavedSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** True when the broker answers its health check (the same address the worker polls). */
async function brokerHealthy(): Promise<boolean> {
  try {
    const res = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

test('TC-8.1 prepare: a project ready to run is saved while the broker is healthy', async ({ page }) => {
  expect(await brokerHealthy(), 'prepare needs a stack whose broker is healthy: stop the broker after it').toBe(true);
  await rm(PREPARED, { force: true });
  const { handle, projectId } = await projectFor(page);
  await writeFile(PREPARED, JSON.stringify({ handle, projectId } satisfies Prepared));
});

test('TC-8.1: with the broker stopped a new run is queued, the list row and the run detail say it waits for the credential broker', async ({
  page,
}) => {
  const healthy = await brokerHealthy();
  if (REQUIRE_OUTAGE) expect(healthy, 'phase 1 needs a stack whose broker is stopped').toBe(false);
  const prepared = await readPrepared();
  if (REQUIRE_OUTAGE)
    expect(prepared, 'phase 1 needs the project that "TC-8.1 prepare" saves: run it first').not.toBeNull();
  test.skip(healthy, 'needs a stack whose broker is stopped (phase 1 of the outage)');
  test.skip(prepared === null, 'needs the project that "TC-8.1 prepare" saves');
  if (prepared === null) return;
  await rm(STATE, { force: true });

  // The project was prepared with the broker up: only sign in, no setup is walked while the broker is down.
  const { handle, projectId } = prepared;
  await page.goto(`/auth/dev-login?handle=${handle}&redirect=/`);
  await expect(page).toHaveURL(new RegExp(`/o/${handle}/projects$`));
  const runId = await commentOnNewTicket(page, handle, projectId, '/code-review');
  const run = await runOf(page, runId);
  // Saved before any assertion, so phase 2 and the clean-up find the run whatever fails below.
  await writeFile(STATE, JSON.stringify({ handle, projectId, runId, runNumber: run.number } satisfies Saved));

  await expect
    .poll(async () => (await runOf(page, runId)).waitReason, { timeout: 60_000, intervals: [200, 500, 1000] })
    .toBe('broker_unavailable');
  expect((await runOf(page, runId)).status).toBe('queued');

  await page.goto(`/o/${handle}/p/${projectId}/runs`);
  const link = page.getByRole('link', { name: `Run ${run.number}`, exact: true });
  await expect(link).toBeVisible();
  const row = page.getByRole('row').filter({ has: link });
  await expect(row).toContainText(NOTE);

  await link.click();
  const notice = page.getByRole('status', { name: NOTICE });
  await expect(notice).toContainText(NOTE);
  await expect(notice).toContainText(BODY);
  await expect(notice).toContainText(HINT);
  await expect(notice, 'no queue position while the broker is down').not.toContainText('Queue position');
  console.log('TC-8.1 phase 1 done: start the broker again, then run TC-8.2 with E2E_REQUIRE_BROKER_RESTORED=1');
});

test('TC-8.2: after the broker is started again the queued run starts by itself and the blocked note is gone', async ({
  browser,
}) => {
  const healthy = await brokerHealthy();
  const saved = await readState();
  if (REQUIRE_RESTORED) {
    expect(healthy, 'phase 2 needs a stack whose broker was started again').toBe(true);
    expect(saved, 'phase 2 needs the state file that TC-8.1 writes: run it first').not.toBeNull();
  }
  test.skip(!healthy, 'needs a stack whose broker is healthy again');
  test.skip(saved === null, 'needs the state file that TC-8.1 writes');
  if (saved === null) return;

  const ctx = await browser.newContext();
  try {
    const page = await signInAs(ctx, saved.handle);
    try {
      await page.goto(`/o/${saved.handle}/p/${saved.projectId}/runs/${saved.runNumber}`);
      // Nothing is done here except watching: the run leaves queued on its own.
      await expect
        .poll(async () => (await runOf(page, saved.runId)).status, { timeout: 120_000, intervals: [500, 1000, 2000] })
        .not.toBe('queued');
      expect((await runOf(page, saved.runId)).waitReason).toBeNull();
      await expect(page.getByRole('status', { name: NOTICE })).toHaveCount(0);
      await expect(page.getByText(NOTE, { exact: true })).toHaveCount(0);
    } finally {
      await endLiveRuns(page).catch(() => null);
      await rm(STATE, { force: true });
      await rm(PREPARED, { force: true });
    }
  } finally {
    await ctx.close().catch(() => null);
  }
});

test('TC-8.3: with the broker healthy a new run starts and no credential broker blocked note is shown', async ({
  page,
}) => {
  const healthy = await brokerHealthy();
  test.skip(!healthy, 'needs a stack whose broker is healthy');
  const { handle, projectId } = await projectFor(page);
  const runId = await commentOnNewTicket(page, handle, projectId, '/code-review');
  try {
    await waitForStatus(page, runId, 'running', 90_000);
    const run = await runOf(page, runId);
    expect(run.waitReason).toBeNull();
    await page.goto(`/o/${handle}/p/${projectId}/runs/${run.number}`);
    await expect(page.getByRole('status', { name: NOTICE })).toHaveCount(0);
    await expect(page.getByText(NOTE, { exact: true })).toHaveCount(0);
  } finally {
    await cancelRun(page, runId).catch(() => null);
  }
});
