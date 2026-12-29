import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { SetupTestDto } from '@agentdesk/contracts';
import { expect, type Page, test } from '@playwright/test';
import { API, cancelRun, commentOnNewTicket, endLiveRuns, ok, projectFor, runOf, waitForStatus } from './helpers';

/*
 * Local end-to-end for an unreadable capacity gate (ADR-0109): a run keeps asking for its slot past the 5 tries it had
 * before, and starts once the gate answers. A setup test's first request follows the same rule. The outage is made from
 * outside the app, through Temporal: the `resource-gate` workflow is replaced by a stand-in under the same id on a task
 * queue no worker polls, so a slot request is signalled and its answer can never be read. Terminating the stand-in lets
 * the next try start a fresh gate.
 *
 * Every run of the stack waits while the gate is replaced, and the fresh gate has lost the queue, so these cases run only
 * with `E2E_GATE_OUTAGE=1`, on a stack nothing else is using. They need the `temporal` CLI on PATH
 * (docs/runbooks/tests-and-e2e.md section 3a).
 *
 * The 15-minute give-up and the backoff waits are not proven here (fixed constants): see
 * apps/worker/test/run.workflow.slot-retry.test.ts for a run and apps/worker/test/setup-test.workflow.test.ts for a
 * setup test.
 */
test.describe.configure({ timeout: 420_000, mode: 'serial' });

const GATE_ID = 'resource-gate';
const STAND_IN = 'E2eUnreadableGate';
const run = promisify(execFile);

/** Runs the `temporal` CLI against the stack's Temporal server. */
async function temporal(...args: string[]): Promise<string> {
  const { stdout } = await run('temporal', [
    ...args,
    '--address',
    process.env['TEMPORAL_ADDRESS'] ?? '127.0.0.1:7233',
    '--namespace',
    process.env['TEMPORAL_NAMESPACE'] ?? 'agentdesk',
  ]);
  return stdout;
}

const Described = z.object({
  workflowExecutionInfo: z.object({ type: z.object({ name: z.string() }), status: z.string() }),
  pendingActivities: z
    .array(z.object({ activityType: z.object({ name: z.string() }), attempt: z.number() }))
    .default([]),
});

async function describeWorkflow(workflowId: string): Promise<z.infer<typeof Described>> {
  return Described.parse(JSON.parse(await temporal('workflow', 'describe', '--workflow-id', workflowId, '-o', 'json')));
}

/** The try a workflow's pending activity is on; 0 when it is not pending. */
async function activityTry(workflowId: string, activity: string): Promise<number> {
  const { pendingActivities } = await describeWorkflow(workflowId);
  return pendingActivities.find((a) => a.activityType.name === activity)?.attempt ?? 0;
}

/** The try the run's slot request is on; 0 when no request is pending. */
const slotTry = (runId: string): Promise<number> => activityTry(`run-${runId}`, 'requestSlot');

async function replaceGate(): Promise<void> {
  await temporal(
    ...['workflow', 'start', '--workflow-id', GATE_ID, '--type', STAND_IN, '--task-queue', 'e2e-unreadable-gate'],
    ...['--id-conflict-policy', 'TerminateExisting'],
  );
}

/** Terminates the stand-in; leaves a real gate (or none) alone, so it is safe to call twice. */
async function restoreGate(): Promise<void> {
  const gate = await describeWorkflow(GATE_ID).catch(() => null);
  if (gate?.workflowExecutionInfo.type.name !== STAND_IN) return;
  if (!gate.workflowExecutionInfo.status.endsWith('RUNNING')) return;
  await temporal('workflow', 'terminate', '--workflow-id', GATE_ID, '--reason', 'e2e: gate outage over');
}

test.skip(process.env['E2E_GATE_OUTAGE'] !== '1', 'replaces the stack-wide capacity gate: set E2E_GATE_OUTAGE=1');

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

/** The setup test a case started, ended after it whatever happened. */
let setupTestId = '';

test.afterEach(async ({ page }) => {
  await restoreGate();
  if (setupTestId) await page.request.post(`/api/setup-tests/${setupTestId}/end`).catch(() => null);
  setupTestId = '';
  await endLiveRuns(page);
});

test('a run survives an unreadable capacity gate past 5 tries and starts once the gate answers', async ({ page }) => {
  const { handle, projectId } = await projectFor(page);
  await replaceGate();
  const runId = await commentOnNewTicket(page, handle, projectId, '/code-review');

  await expect.poll(() => slotTry(runId), { timeout: 240_000, intervals: [1000] }).toBeGreaterThan(5);
  expect((await runOf(page, runId)).status).toBe('queued');

  await restoreGate();
  await expect
    .poll(async () => (await runOf(page, runId)).status, { timeout: 180_000, intervals: [1000] })
    .toMatch(/^(running|idle)$/);
  await cancelRun(page, runId);
});

test('cancelling a run while the capacity gate is unreadable ends it cancelled', async ({ page }) => {
  const { handle, projectId } = await projectFor(page);
  await replaceGate();
  const runId = await commentOnNewTicket(page, handle, projectId, '/code-review');
  await expect.poll(() => slotTry(runId), { timeout: 60_000, intervals: [500] }).toBeGreaterThan(1);

  await page.request.post(`/api/runs/${runId}/cancel`);
  await waitForStatus(page, runId, 'cancelled', 90_000);
  await expect
    .poll(async () => (await describeWorkflow(`run-${runId}`)).workflowExecutionInfo.status)
    .toMatch(/COMPLETED$/);
  expect(await slotTry(runId)).toBe(0);
});

/** Starts a setup test on the project, noted for the cleanup after the case. */
async function startSetupTest(page: Page, projectId: string): Promise<void> {
  setupTestId = SetupTestDto.parse(
    await ok(
      await page.request.post(`/api/projects/${projectId}/setup-tests`, { data: { script: 'echo gate outage\n' } }),
      200,
      'start setup test',
    ),
  ).id;
}

async function latestSetupTest(page: Page, projectId: string): Promise<SetupTestDto | null> {
  return SetupTestDto.nullable().parse(
    await ok(await page.request.get(`/api/projects/${projectId}/setup-tests/latest`), 200, 'latest setup test'),
  );
}

/** The try the setup test's slot request is on; 0 when no request is pending. */
const setupSlotTry = (): Promise<number> => activityTry(`setup-test-${setupTestId}`, 'requestSetupTestSlot');

test('a setup test survives an unreadable capacity gate past 5 tries and passes once the gate answers', async ({
  page,
}) => {
  const { projectId } = await projectFor(page);
  await replaceGate();
  await startSetupTest(page, projectId);

  await expect.poll(setupSlotTry, { timeout: 240_000, intervals: [1000] }).toBeGreaterThan(5);
  expect((await latestSetupTest(page, projectId))?.status).toBe('queued');

  await restoreGate();
  await expect
    .poll(async () => (await latestSetupTest(page, projectId))?.status, { timeout: 180_000, intervals: [1000] })
    .toBe('passed');
  expect((await latestSetupTest(page, projectId))?.id).toBe(setupTestId);
});

test('ending a setup test while the capacity gate is unreadable ends it ended', async ({ page }) => {
  const { projectId } = await projectFor(page);
  await replaceGate();
  await startSetupTest(page, projectId);
  await expect.poll(setupSlotTry, { timeout: 60_000, intervals: [500] }).toBeGreaterThan(1);

  await ok(await page.request.post(`/api/setup-tests/${setupTestId}/end`), 202, 'end setup test');
  // A try in flight settles first, then the workflow finalizes and completes, with the gate still unreadable.
  await expect
    .poll(async () => (await describeWorkflow(`setup-test-${setupTestId}`)).workflowExecutionInfo.status, {
      timeout: 180_000,
      intervals: [1000],
    })
    .toMatch(/COMPLETED$/);
  expect(await setupSlotTry()).toBe(0);
  const ended = await latestSetupTest(page, projectId);
  expect(ended).toMatchObject({ id: setupTestId, status: 'ended' });
});
