import { randomBytes, randomInt } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { AgentDto, RuleDto, type AllocationLimits, type RunnerSize } from '@agentdesk/contracts';
import {
  exclusivePlatform,
  API,
  CommentResult,
  REPO,
  asPlatformAdmin,
  createOrg,
  inviteAndSignIn,
  lifecycleTexts,
  mappedAuthorOn,
  ok,
  podLimits,
  runOf,
  seedOrgLimits,
  seedProjectLimits,
  setRunnerSize,
  touchPodFile,
  waitForStatus,
} from './helpers';
import { createFakeProject } from './rbac-cast';

exclusivePlatform();

/*
 * Local end-to-end for the runner size a project admin saves (ADR-0109:
 * TC-3.2, TC-3.3).
 *
 * One `e2e-rsz-<rand>` org (orgs cannot be deleted) with a project P1 whose Maximum is CPU 4 cores and RAM 8 GB and whose
 * runner size is CPU 1 and RAM 2 GB. A run that reaches `idle` holds its reservation until it is cancelled, so the fake pod
 * needs no other hold. The pod-spec marker of the fake pod is its `job.json`, which keeps the limits the Job was created with.
 */
test.describe.configure({ timeout: 300_000, mode: 'serial' });

const OLD: RunnerSize = { cpuMillicores: 1000, memoryMiB: 2048 };
const NEW: RunnerSize = { cpuMillicores: 2000, memoryMiB: 4096 };
const P1_MAX: AllocationLimits = {
  cpu: { guaranteed: 0, maximum: 4000 },
  memory: { guaranteed: 0, maximum: 8192 },
};
const NO_LIMITS: AllocationLimits = { cpu: { guaranteed: 0, maximum: 0 }, memory: { guaranteed: 0, maximum: 0 } };
const ORG_LIMITS: AllocationLimits = {
  cpu: { guaranteed: 0, maximum: 8000 },
  memory: { guaranteed: 0, maximum: 16384 },
};

let pa: APIRequestContext;
let ownerCtx: BrowserContext;
let adminCtx: BrowserContext;
let owner: Page;
let admin: Page;
let orgId: string;
let orgName: string;
let projectId: string;
const runs: string[] = [];
let earlier = '';

const tag = (): string => randomBytes(4).toString('hex');

async function startRun(): Promise<string> {
  const ticketNumber = randomInt(100_000, 1_000_000_000);
  await ok(
    await owner.request.post('/dev/fake/tickets', {
      data: { repoPath: REPO, number: ticketNumber, kind: 'pr', title: `rsz ${tag()}` },
    }),
    201,
    'fake ticket',
  );
  const as = await mappedAuthorOn(owner.request, projectId);
  const comment = CommentResult.parse(
    await ok(
      await owner.request.post('/dev/fake/comments', {
        data: {
          repoPath: REPO,
          ticketNumber,
          body: '/e2e-run',
          deliver: 'webhook',
          projectId,
          author: as.providerLogin,
          authorId: as.providerUserId,
        },
      }),
      201,
      'fake comment',
    ),
  );
  expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();
  runs.push(comment.runId ?? '');
  return comment.runId ?? '';
}

async function setup(browser: Browser): Promise<void> {
  orgName = `e2e-rsz-${tag()}`;
  const org = await createOrg(pa, orgName, orgName);
  orgId = org.id;
  await seedOrgLimits(pa, orgId, ORG_LIMITS);
  ownerCtx = await browser.newContext();
  owner = await ownerCtx.newPage();
  await inviteAndSignIn(owner, pa, orgId, `${orgName}-own`, 'owner', { type: 'org' });
  const dto = await createFakeProject({ api: owner.request }, { repoPath: REPO, triggerMode: 'webhook' });
  projectId = dto.id;
  await seedProjectLimits(owner.request, orgId, projectId, P1_MAX);
  await setRunnerSize(owner.request, projectId, OLD);
  const agent = AgentDto.parse(await ok(await owner.request.get(`/api/projects/${projectId}/agent`), 200, 'agent'));
  await ok(
    await owner.request.put(`/api/agents/${agent.id}/credential`, {
      data: { type: 'api_key', value: `sk-ant-e2e-${randomBytes(8).toString('hex')}` },
    }),
    200,
    'set credential',
  );
  RuleDto.parse(
    await ok(
      await owner.request.post(`/api/projects/${projectId}/rules`, {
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
  adminCtx = await browser.newContext();
  admin = await adminCtx.newPage();
  await inviteAndSignIn(admin, pa, orgId, `${orgName}-adm`, 'admin', { type: 'project', projectIds: [projectId] });
  // The run of TC-3.3: started with the old size and left running.
  earlier = await startRun();
  await waitForStatus(owner, earlier, 'idle', 120_000);
}

test.beforeAll(async ({ browser, request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`scripts/runner-stack.sh up\``).toBe(true);
  pa = await asPlatformAdmin();
  await setup(browser);
});

test.afterAll(async () => {
  for (const runId of runs) await owner?.request.post(`/api/runs/${runId}/cancel`).catch(() => null);
  for (const runId of runs) {
    await expect
      .poll(async () => (await runOf(owner, runId)).status, { timeout: 60_000 })
      .toMatch(/^(cancelled|succeeded|failed|timed_out|expired)$/)
      .catch(() => null);
  }
  if (projectId) await seedProjectLimits(owner.request, orgId, projectId, NO_LIMITS).catch(() => null);
  if (orgId) await seedOrgLimits(pa, orgId, { cpu: NO_LIMITS.cpu, memory: NO_LIMITS.memory }).catch(() => null);
  await ownerCtx?.close().catch(() => null);
  await adminCtx?.close().catch(() => null);
  await pa?.dispose().catch(() => null);
});

test.describe('BR-3: a project admin saves the runner size', () => {
  test('TC-3.2: the saved size shows after a reload, Runs at once follows it, and a new run gets a pod of that size', async () => {
    // The runner size moved from Limits to the Runners page (ADR-0109): the default runner's General tab.
    const runnersUrl = `/o/${orgName}/p/${projectId}/desk/runners?tab=general`;
    await admin.goto(runnersUrl);
    await expect(admin.getByRole('heading', { level: 1, name: 'Runners', exact: true })).toBeVisible();
    // Before: floor(4 / 1) = 4 and floor(8 / 2) = 4.
    await expect(admin.getByLabel('Runs at once', { exact: true })).toHaveText('4');
    expect(await podLimits(earlier), 'the earlier run has a pod of the old size').toEqual(OLD);

    await admin.getByLabel('CPU (cores)', { exact: true }).fill('2');
    await admin.getByLabel('Memory (GB)', { exact: true }).fill('4');
    await admin.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(admin.getByText('Runner saved', { exact: true })).toBeVisible();
    await admin.goto(runnersUrl);
    await expect(admin.getByLabel('CPU (cores)', { exact: true })).toHaveValue('2');
    await expect(admin.getByLabel('Memory (GB)', { exact: true })).toHaveValue('4');
    // After: floor(4 / 2) = 2 and floor(8 / 4) = 2, the lower of the two.
    await expect(admin.getByLabel('Runs at once', { exact: true })).toHaveText('2');

    const next = await startRun();
    await waitForStatus(owner, next, 'idle', 120_000);
    expect(await podLimits(next), "the new run's pod is created with CPU 2 and 4 GB").toEqual(NEW);
    // The size the run was given reaches the run detail through intake, the worker and the API (#554).
    expect((await runOf(owner, next)).runner?.size, 'the run records CPU 2 and 4 GB').toEqual(NEW);
  });

  test('TC-3.3: the run started before the change keeps its old size and keeps running', async () => {
    expect((await runOf(owner, earlier)).status, 'the earlier run is still running').toBe('idle');
    expect(await podLimits(earlier), 'its pod still has the old size').toEqual(OLD);
    expect((await runOf(owner, earlier)).runner?.size, 'it still records the old size').toEqual(OLD);
  });
});

/*
 * Credential broker, step 2 (BR-10, BR-39): a run that does not fit waits and never fails, and a resume that fits
 * exactly starts. Pod limits equal the reservation, so the fake cluster's own counting agrees with the capacity gate.
 * A second org (`e2e-rszb-<rand>`) with its own project, whose Maximum fits exactly two runs of one UNIT.
 */
const UNIT: RunnerSize = { cpuMillicores: 500, memoryMiB: 1024 };
const TWO_UNITS: AllocationLimits = {
  cpu: { guaranteed: 0, maximum: UNIT.cpuMillicores * 2 },
  memory: { guaranteed: 0, maximum: UNIT.memoryMiB * 2 },
};
const ONE_UNIT: AllocationLimits = {
  cpu: { guaranteed: 0, maximum: UNIT.cpuMillicores },
  memory: { guaranteed: 0, maximum: UNIT.memoryMiB },
};
const ENDED = /^(cancelled|succeeded|failed|timed_out|expired)$/;
const PENDING_TIMEOUT = /pod pending for over 120/i;

interface CapacityWorld {
  ctx: BrowserContext;
  page: Page;
  orgId: string;
  orgName: string;
  projectId: string;
  runs: string[];
}

async function capacityWorld(browser: Browser, limits: AllocationLimits): Promise<CapacityWorld> {
  const orgName = `e2e-rszb-${tag()}`;
  const org = await createOrg(pa, orgName, orgName);
  await seedOrgLimits(pa, org.id, ORG_LIMITS);
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await inviteAndSignIn(page, pa, org.id, `${orgName}-own`, 'owner', { type: 'org' });
  const dto = await createFakeProject({ api: page.request }, { repoPath: REPO, triggerMode: 'webhook' });
  await seedProjectLimits(page.request, org.id, dto.id, limits);
  await setRunnerSize(page.request, dto.id, UNIT);
  // autoResumeMax 0: a killed pod pauses the run at once instead of resuming it by itself.
  await ok(await page.request.patch(`/api/projects/${dto.id}`, { data: { autoResumeMax: 0 } }), 200, 'no auto resume');
  const agent = AgentDto.parse(await ok(await page.request.get(`/api/projects/${dto.id}/agent`), 200, 'agent'));
  await ok(
    await page.request.put(`/api/agents/${agent.id}/credential`, {
      data: { type: 'api_key', value: `sk-ant-e2e-${randomBytes(8).toString('hex')}` },
    }),
    200,
    'set credential',
  );
  RuleDto.parse(
    await ok(
      await page.request.post(`/api/projects/${dto.id}/rules`, {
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
  return { ctx, page, orgId: org.id, orgName, projectId: dto.id, runs: [] };
}

async function startRunIn(w: CapacityWorld): Promise<string> {
  const ticketNumber = randomInt(100_000, 1_000_000_000);
  await ok(
    await w.page.request.post('/dev/fake/tickets', {
      data: { repoPath: REPO, number: ticketNumber, kind: 'pr', title: `rszb ${tag()}` },
    }),
    201,
    'fake ticket',
  );
  const as = await mappedAuthorOn(w.page.request, w.projectId);
  const comment = CommentResult.parse(
    await ok(
      await w.page.request.post('/dev/fake/comments', {
        data: {
          repoPath: REPO,
          ticketNumber,
          body: '/e2e-run',
          deliver: 'webhook',
          projectId: w.projectId,
          author: as.providerLogin,
          authorId: as.providerUserId,
        },
      }),
      201,
      'fake comment',
    ),
  );
  expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();
  w.runs.push(comment.runId ?? '');
  return comment.runId ?? '';
}

async function closeWorld(w: CapacityWorld | undefined): Promise<void> {
  if (!w) return;
  for (const runId of w.runs) await w.page.request.post(`/api/runs/${runId}/cancel`).catch(() => null);
  for (const runId of w.runs) {
    await expect
      .poll(async () => (await runOf(w.page, runId)).status, { timeout: 60_000 })
      .toMatch(ENDED)
      .catch(() => null);
  }
  await seedProjectLimits(w.page.request, w.orgId, w.projectId, NO_LIMITS).catch(() => null);
  await seedOrgLimits(pa, w.orgId, { cpu: NO_LIMITS.cpu, memory: NO_LIMITS.memory }).catch(() => null);
  await w.ctx.close().catch(() => null);
}

test.describe('BR-10: a run that does not fit waits for capacity and never fails', () => {
  let w: CapacityWorld;
  let waiting = '';

  test.beforeAll(async ({ browser }) => {
    w = await capacityWorld(browser, TWO_UNITS);
  });
  test.afterAll(async () => closeWorld(w));

  test('TC-10.1: with N-1 runs running and room for one more, the next run starts', async () => {
    const first = await startRunIn(w);
    await waitForStatus(w.page, first, 'idle', 120_000);
    const second = await startRunIn(w);
    await waitForStatus(w.page, second, 'idle', 120_000);
    expect(await podLimits(second), 'the pod is created with exactly the reservation').toEqual(UNIT);
  });

  test('TC-10.2: with N runs running, run N+1 is queued with "Waiting for capacity" on the list and the detail', async () => {
    waiting = await startRunIn(w);
    await expect.poll(async () => (await runOf(w.page, waiting)).waitReason, { timeout: 60_000 }).toBe('project_full');
    const run = await runOf(w.page, waiting);
    expect(run.status).toBe('queued');
    await w.page.goto(`/o/${w.orgName}/p/${w.projectId}/runs`);
    const link = w.page.getByRole('link', { name: `Run ${run.number}`, exact: true });
    await expect(link).toBeVisible();
    await expect(w.page.getByRole('row').filter({ has: link })).toContainText('Waiting for capacity');
    await w.page.goto(`/o/${w.orgName}/p/${w.projectId}/runs/${run.number}`);
    await expect(w.page.getByRole('status', { name: 'Waiting for capacity' })).toBeVisible();
  });

  test('TC-10.3: run N+1 waits past 120 s without failing, and starts when one of the N runs ends', async () => {
    const watchedFrom = Date.now();
    while (Date.now() - watchedFrom < 125_000) {
      const run = await runOf(w.page, waiting);
      expect(run.status, 'the waiting run never fails or ends').toBe('queued');
      await w.page.waitForTimeout(5_000);
    }
    expect((await lifecycleTexts(w.page, waiting)).join('\n')).not.toMatch(PENDING_TIMEOUT);

    await ok(await w.page.request.post(`/api/runs/${w.runs[0] ?? ''}/cancel`), 202, 'cancel one');
    await waitForStatus(w.page, w.runs[0] ?? '', 'cancelled', 90_000);
    await waitForStatus(w.page, waiting, 'idle', 120_000);
  });
});

test.describe('BR-39: a resume that fits exactly starts', () => {
  let w: CapacityWorld;

  test.beforeAll(async ({ browser }) => {
    w = await capacityWorld(browser, ONE_UNIT);
  });
  test.afterAll(async () => closeWorld(w));

  test('TC-39.1: a paused run resumes when the remaining capacity is exactly its size, and never fails with a pending timeout', async () => {
    const runId = await startRunIn(w);
    await waitForStatus(w.page, runId, 'idle', 120_000);
    // The pod is lost: with no automatic resume the run pauses and gives its slot back.
    await touchPodFile(runId, 'hardkill');
    await waitForStatus(w.page, runId, 'paused', 90_000);

    const run = await runOf(w.page, runId);
    await w.page.goto(`/o/${w.orgName}/p/${w.projectId}/runs/${run.number}`);
    await w.page.getByRole('button', { name: 'Resume', exact: true }).click();
    await waitForStatus(w.page, runId, 'idle', 120_000);
    expect((await lifecycleTexts(w.page, runId)).join('\n')).not.toMatch(PENDING_TIMEOUT);
    expect(await podLimits(runId), 'the resumed pod is created with exactly the reservation').toEqual(UNIT);
  });
});
