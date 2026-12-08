import { randomBytes, randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test';
import {
  AgentDto,
  InstallResponse,
  ProjectDto,
  RuleDto,
  type AllocationLimits,
  type RunnerSize,
} from '@agentdesk/contracts';
import {
  exclusivePlatform,
  API,
  CommentResult,
  FAKE_STATE_DIR,
  REPO,
  asPlatformAdmin,
  createOrg,
  deskAgentUrl,
  inviteAndSignIn,
  mappedAuthorOn,
  ok,
  runOf,
  seedOrgLimits,
  seedProjectLimits,
  setRunnerSize,
  waitForStatus,
} from './helpers';

exclusivePlatform();

/*
 * Local end-to-end for the runner size a project admin saves (spec 2026-12-01-hierarchical-resource-allocation-design.md
 * "E2E requirements": TC-3.2, TC-3.3).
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

/** The cpu and memory limits the fake cluster kept for the run's Job (null while the Job does not exist yet). */
async function podLimits(runId: string): Promise<RunnerSize | null> {
  const raw = await readFile(`${FAKE_STATE_DIR}/kube/run-${runId}/job.json`, 'utf8').catch(() => null);
  if (raw === null) return null;
  const parsed = JSON.parse(raw) as { limits?: RunnerSize };
  return parsed.limits ?? null;
}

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
  const install = InstallResponse.parse(
    await ok(await owner.request.post('/api/connections/fake/install'), 201, 'install fake connection'),
  );
  const url = new URL(install.url);
  const callback = await owner.request.get(`${url.pathname}${url.search}`, { maxRedirects: 0 });
  expect(callback.status(), 'fake install callback').toBe(302);
  const connectionId = new URL(callback.headers()['location'] ?? '', 'http://localhost').searchParams.get('connection');
  expect(connectionId, 'fake install callback location').toBeTruthy();
  const dto = ProjectDto.parse(
    await ok(
      await owner.request.post('/api/projects', {
        data: { connectionId: connectionId ?? '', repoPath: REPO, triggerMode: 'webhook' },
      }),
      201,
      'create project',
    ),
  );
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
          command: 'e2e-run',
          labelFilter: [],
          target: 'any',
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
    await admin.goto(`${deskAgentUrl(orgName, projectId)}?tab=limits`);
    await expect(admin.getByRole('heading', { level: 1, name: 'Limits', exact: true })).toBeVisible();
    // Before: floor(4 / 1) = 4 and floor(8 / 2) = 4.
    await expect(admin.getByLabel('Runs at once', { exact: true })).toHaveText('4');
    expect(await podLimits(earlier), 'the earlier run has a pod of the old size').toEqual(OLD);

    await admin.getByLabel('CPU (cores)', { exact: true }).fill('2');
    await admin.getByLabel('Memory (GB)', { exact: true }).fill('4');
    await admin.getByRole('button', { name: 'Save limits', exact: true }).click();
    await expect(admin.getByText('Limits saved', { exact: true })).toBeVisible();
    await admin.reload();
    await expect(admin.getByLabel('CPU (cores)', { exact: true })).toHaveValue('2');
    await expect(admin.getByLabel('Memory (GB)', { exact: true })).toHaveValue('4');
    // After: floor(4 / 2) = 2 and floor(8 / 4) = 2, the lower of the two.
    await expect(admin.getByLabel('Runs at once', { exact: true })).toHaveText('2');

    const next = await startRun();
    await waitForStatus(owner, next, 'idle', 120_000);
    expect(await podLimits(next), "the new run's pod is created with CPU 2 and 4 GB").toEqual(NEW);
  });

  test('TC-3.3: the run started before the change keeps its old size and keeps running', async () => {
    expect((await runOf(owner, earlier)).status, 'the earlier run is still running').toBe('idle');
    expect(await podLimits(earlier), 'its pod still has the old size').toEqual(OLD);
  });
});
