import { randomBytes, randomInt } from 'node:crypto';
import { existsSync } from 'node:fs';
import { expect, test, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import {
  AgentDto,
  RuleDto,
  RunEventDto,
  SetupTestDto,
  type AllocationLimits,
  type RunnerSize,
} from '@agentdesk/contracts';
import {
  exclusivePlatform,
  AMPLE_LIMITS,
  API,
  CommentResult,
  FAKE_STATE_DIR,
  REPO,
  asPlatformAdmin,
  createOrg,
  inviteAndSignIn,
  mappedAuthorOn,
  ok,
  runOf,
  seedOrgLimits,
  seedProjectLimits,
  setRunnerSize,
  waitForStatus,
} from './helpers';
import { createFakeProject } from './rbac-cast';

exclusivePlatform();

/*
 * Local end-to-end for #574: a setup test waits for a free slot in the capacity gate (ADR-0109), the same way a run
 * does, and creates its pod only once it has one. The test's slot is its runner's size (1536 MiB of memory here). The
 * project's memory maximum is 2048 MiB and a held run takes 1536 MiB of it, so the runner-sized test (1536 MiB more)
 * does not fit beside it and cannot start until the run is cancelled.
 *
 * That the pod is created only after the slot is granted is proved by the worker test "waits for a free slot in the
 * capacity gate before it creates the pod" (apps/worker/test/setup-test.workflow.test.ts). It is not checked here: the
 * fake runtime goes from create to finalize (which deletes the pod) faster than any poll can see.
 *
 * The org is its own (`e2e-stq-<rand>`, orgs cannot be deleted). Every wait polls the API (no sleeps). The teardown
 * ends the test, cancels the run and gives the limits back.
 */
test.describe.configure({ timeout: 300_000, mode: 'serial' });

/** The project's memory maximum, MiB: room for one 1536 MiB slot (a run or a runner-sized test), not for two. */
const PROJECT_MEMORY_MAX_MIB = 2048;
/** One held run: it leaves less than a runner-sized test's slot of the project's memory maximum. */
const RUN_SIZE: RunnerSize = { cpuMillicores: 500, memoryMiB: 1536 };
const PROJECT_LIMITS: AllocationLimits = {
  cpu: { guaranteed: 0, maximum: AMPLE_LIMITS.cpu.maximum },
  memory: { guaranteed: 0, maximum: PROJECT_MEMORY_MAX_MIB },
};
const NO_LIMITS: AllocationLimits = { cpu: { guaranteed: 0, maximum: 0 }, memory: { guaranteed: 0, maximum: 0 } };

let pa: APIRequestContext;
let ctx: BrowserContext | undefined;
let page: Page;
let orgId = '';
let projectId = '';
let runId = '';
let testId = '';

/** Whether the fake cluster has the setup test's pod. */
const podExists = (id: string): boolean => existsSync(`${FAKE_STATE_DIR}/kube/setup-test-${id}`);

/** When the test's `running` status event was recorded, read from its event stream (which ends once the test has). */
async function runningSince(id: string): Promise<number | null> {
  const res = await page.request.get(`/api/setup-tests/${id}/events`, {
    headers: { accept: 'text/event-stream' },
    timeout: 30_000,
  });
  for (const frame of (await res.text()).split('\n\n')) {
    const lines = frame.split('\n');
    if (!lines.includes('event: event')) continue;
    const data = lines.find((l) => l.startsWith('data: '));
    if (data === undefined) continue;
    const event = RunEventDto.parse(JSON.parse(data.slice('data: '.length)));
    if (event.type === 'status' && event.payload['status'] === 'running') return Date.parse(event.ts);
  }
  return null;
}

/** The project's latest setup test. */
async function latestTest(): Promise<SetupTestDto | null> {
  return SetupTestDto.nullable().parse(
    await ok(await page.request.get(`/api/projects/${projectId}/setup-tests/latest`), 200, 'latest setup test'),
  );
}

test.beforeAll(async ({ browser, request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`scripts/runner-stack.sh up\``).toBe(true);
  pa = await asPlatformAdmin();
  const name = `e2e-stq-${randomBytes(4).toString('hex')}`;
  orgId = (await createOrg(pa, name, name)).id;
  await seedOrgLimits(pa, orgId, AMPLE_LIMITS);
  ctx = await browser.newContext();
  page = await ctx.newPage();
  await inviteAndSignIn(page, pa, orgId, `${name}-own`, 'owner', { type: 'org' });
  const owner = { ctx, page, api: ctx.request };
  const project = await createFakeProject(owner, { repoPath: REPO, triggerMode: 'webhook' });
  projectId = project.id;
  await setRunnerSize(owner.api, projectId, RUN_SIZE);
  await seedProjectLimits(owner.api, orgId, projectId, PROJECT_LIMITS);
  const agent = AgentDto.parse(await ok(await owner.api.get(`/api/projects/${projectId}/agent`), 200, 'agent'));
  await ok(
    await owner.api.put(`/api/agents/${agent.id}/credential`, {
      data: { type: 'api_key', value: `sk-ant-e2e-${randomBytes(8).toString('hex')}` },
    }),
    200,
    'set credential',
  );
  RuleDto.parse(
    await ok(
      await owner.api.post(`/api/projects/${projectId}/rules`, {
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
});

test.afterAll(async () => {
  if (ctx) {
    if (testId) await ctx.request.post(`/api/setup-tests/${testId}/end`).catch(() => null);
    if (runId) await ctx.request.post(`/api/runs/${runId}/cancel`).catch(() => null);
    if (runId) {
      await expect
        .poll(async () => (await runOf(page, runId)).status, { timeout: 60_000 })
        .toMatch(/^(cancelled|succeeded|failed|timed_out|expired)$/)
        .catch(() => null);
    }
    await seedProjectLimits(ctx.request, orgId, projectId, NO_LIMITS).catch(() => null);
    await ctx.close().catch(() => null);
  }
  if (orgId) await seedOrgLimits(pa, orgId, NO_LIMITS).catch(() => null);
  await pa?.dispose().catch(() => null);
});

test('#574: a setup test waits while a run holds the project capacity, then starts when the run is cancelled', async () => {
  // A held run: it reaches `idle` and keeps its reservation until it is cancelled.
  const ticketNumber = randomInt(100_000, 1_000_000_000);
  await ok(
    await page.request.post('/dev/fake/tickets', {
      data: { repoPath: REPO, number: ticketNumber, kind: 'pr', title: `stq ${randomBytes(3).toString('hex')}` },
    }),
    201,
    'fake ticket',
  );
  const as = await mappedAuthorOn(page.request, projectId);
  const comment = CommentResult.parse(
    await ok(
      await page.request.post('/dev/fake/comments', {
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
  runId = comment.runId ?? '';
  expect(runId, `comment outcome ${comment.outcome}`).toBeTruthy();
  await waitForStatus(page, runId, 'idle', 120_000);

  // The setup test does not fit next to the run: it stays queued and no pod is created for it.
  const started = SetupTestDto.parse(
    await ok(
      await page.request.post(`/api/projects/${projectId}/setup-tests`, { data: { script: 'echo capacity\n' } }),
      200,
      'start setup test',
    ),
  );
  testId = started.id;
  expect(started.status).toBe('queued');
  expect(podExists(testId), 'no pod before the test has a slot').toBe(false);
  expect((await latestTest())?.status).toBe('queued');
  expect((await runOf(page, runId)).status, 'the run still holds its slot').toBe('idle');

  // Free the slot: the test gets its slot, its pod is created and it runs to the end.
  const cancelledAt = Date.now();
  await ok(await page.request.post(`/api/runs/${runId}/cancel`), 202, 'cancel');
  await waitForStatus(page, runId, 'cancelled', 90_000);
  await expect
    .poll(async () => (await latestTest())?.status, { timeout: 120_000, intervals: [100, 200, 500] })
    .toBe('passed');

  // The test became `running` (its pod was created) only after the cancel freed the slot. Without the capacity gate it
  // would have started while the run held the project's memory, so its running event would predate the cancel.
  const since = await runningSince(testId);
  expect(since, 'the test recorded a running status').not.toBeNull();
  expect(since ?? 0, 'the test started only after the run was cancelled').toBeGreaterThanOrEqual(cancelledAt);
});

test('TC-39.2: a setup test starts and completes when exactly the runner size is free, never failing with a pending timeout', async () => {
  // Nothing holds capacity and the project's maximum is exactly the runner's size (one slot, no room to spare).
  await seedProjectLimits(page.request, orgId, projectId, {
    cpu: { guaranteed: 0, maximum: RUN_SIZE.cpuMillicores },
    memory: { guaranteed: 0, maximum: RUN_SIZE.memoryMiB },
  });
  const started = SetupTestDto.parse(
    await ok(
      await page.request.post(`/api/projects/${projectId}/setup-tests`, { data: { script: 'echo exact capacity\n' } }),
      200,
      'start setup test',
    ),
  );
  testId = started.id;
  await expect
    .poll(async () => (await latestTest())?.status, { timeout: 120_000, intervals: [100, 200, 500] })
    .toBe('passed');
  const done = await latestTest();
  expect(done?.id, 'the finished test is the one just started').toBe(testId);
  // A passed test is the outcome the case names: it ran to its end (a pod pending timeout would end it `failed`).
  expect(done?.status).toBe('passed');
  expect(done?.finishedAt, 'the test finished').not.toBeNull();
});

test('TC-39.3: a setup test starts and completes at exactly the runner size when the runner has a Setup only secret named in its script', async () => {
  // Same capacity as TC-39.2: the project's maximum is exactly the runner's size. The script names the secret.
  await ok(
    await page.request.post(`/api/projects/${projectId}/env-secrets`, {
      data: { name: 'E2E_SETUP_TOKEN', value: `setup-${randomBytes(6).toString('hex')}`, mode: 'setup_only' },
    }),
    201,
    'add setup only secret',
  );
  await seedProjectLimits(page.request, orgId, projectId, {
    cpu: { guaranteed: 0, maximum: RUN_SIZE.cpuMillicores },
    memory: { guaranteed: 0, maximum: RUN_SIZE.memoryMiB },
  });
  const started = SetupTestDto.parse(
    await ok(
      await page.request.post(`/api/projects/${projectId}/setup-tests`, {
        data: { script: 'echo "using $E2E_SETUP_TOKEN" > /dev/null\n' },
      }),
      200,
      'start setup test',
    ),
  );
  testId = started.id;
  await expect
    .poll(async () => (await latestTest())?.status, { timeout: 120_000, intervals: [100, 200, 500] })
    .toBe('passed');
  const done = await latestTest();
  expect(done?.id, 'the finished test is the one just started').toBe(testId);
  expect(done?.status).toBe('passed');
  expect(done?.finishedAt, 'the test finished').not.toBeNull();
});
