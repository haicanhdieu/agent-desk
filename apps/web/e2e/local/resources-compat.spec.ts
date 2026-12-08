import { randomBytes, randomInt } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test';
import {
  AgentDto,
  InstallResponse,
  PlatformResourcePoolSchema,
  ProjectDto,
  RuleDto,
  type AllocationLimits,
  type ResourceVector,
  type RunnerSize,
  type WaitReason,
} from '@agentdesk/contracts';
import {
  AMPLE_LIMITS,
  API,
  CommentResult,
  REPO,
  asPlatformAdmin,
  createOrg,
  inviteAndSignIn,
  mappedAuthorOn,
  ok,
  platformAdminContext,
  runOf,
  seedOrgLimits,
  seedProjectLimits,
  setRunnerSize,
  signInAs,
  waitForStatus,
} from './helpers';

/*
 * Local end-to-end for orgs that start with no limits and a platform total that is not set (spec
 * 2026-12-01-hierarchical-resource-allocation-design.md "E2E requirements": TC-21.1 to TC-21.3, TC-24.1, TC-24.2, TC-28.4).
 *
 * The pre-existing 0/0 org (BR-21) is made the way a deploy makes it: an org that already has a run running and a run
 * paused has its limits taken back to 0 and 0. The new org (BR-24) is created with no allocation row at all. Each describe
 * builds its own `e2e-adm-<rand>` org (orgs cannot be deleted); a run that reaches `idle` holds its reservation until it is
 * cancelled, so the fake pod needs no other hold. Waits poll the run through the API (no sleeps).
 *
 * TC-28.4 needs a running run when the total is not set, and the total comes from the stack's environment, so it has two
 * phases like TC-28.3 of resources-platform-unset.spec.ts: phase 1 on a normal stack starts a run and writes a state file,
 * phase 2 on a stack restarted with both RESOURCE_POOL_* keys blank (see that file's header) reads the file and checks that
 * the run was not stopped or blocked. Each phase skips on the other kind of stack.
 */
test.describe.configure({ timeout: 300_000 });

/** One run's reservation. */
const UNIT: RunnerSize = { cpuMillicores: 500, memoryMiB: 512 };
const REPOS = [REPO, 'dev/demo-2', 'dev/demo-3'];
const times = (n: number): ResourceVector => ({ cpuMillicores: UNIT.cpuMillicores * n, memoryMiB: UNIT.memoryMiB * n });
const NONE = times(0);
const limitsOf = (guaranteed: ResourceVector, maximum: ResourceVector): AllocationLimits => ({
  cpu: { guaranteed: guaranteed.cpuMillicores, maximum: maximum.cpuMillicores },
  memory: { guaranteed: guaranteed.memoryMiB, maximum: maximum.memoryMiB },
});

let pa: APIRequestContext;

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`scripts/runner-stack.sh up\``).toBe(true);
  pa = await asPlatformAdmin();
});

test.afterAll(async () => {
  await pa?.dispose().catch(() => null);
});

const tag = (): string => randomBytes(4).toString('hex');

interface Owner {
  ctx: BrowserContext;
  page: Page;
  api: APIRequestContext;
}

interface Project {
  id: string;
  name: string;
}

interface Org {
  id: string;
  name: string;
  owner: Owner;
  connectionId: string;
  projects: Project[];
  runs: string[];
}

/** A fresh org with `limits` and a signed-in owner who has the fake connection installed. */
async function newOrg(browser: Browser, limits: AllocationLimits | null): Promise<Org> {
  const name = `e2e-adm-${tag()}`;
  const created = await createOrg(pa, name, name);
  if (limits) await seedOrgLimits(pa, created.id, limits);
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await inviteAndSignIn(page, pa, created.id, `${name}-own`, 'owner', { type: 'org' });
  const owner: Owner = { ctx, page, api: ctx.request };
  const install = InstallResponse.parse(
    await ok(await owner.api.post('/api/connections/fake/install'), 201, 'install fake connection'),
  );
  const url = new URL(install.url);
  const callback = await owner.api.get(`${url.pathname}${url.search}`, { maxRedirects: 0 });
  expect(callback.status(), 'fake install callback').toBe(302);
  const connectionId = new URL(callback.headers()['location'] ?? '', 'http://localhost').searchParams.get('connection');
  expect(connectionId, 'fake install callback location').toBeTruthy();
  return { id: created.id, name, owner, connectionId: connectionId ?? '', projects: [], runs: [] };
}

/** A project of the org with a credential, the rule `/e2e-run`, a runner size and, when given, its own limits. */
async function newProject(org: Org, size: RunnerSize, limits?: AllocationLimits): Promise<Project> {
  const repo = REPOS[org.projects.length];
  expect(repo, 'a repo is left on the fake board').toBeTruthy();
  const dto = ProjectDto.parse(
    await ok(
      await org.owner.api.post('/api/projects', {
        data: { connectionId: org.connectionId, repoPath: repo, triggerMode: 'webhook' },
      }),
      201,
      `create project ${repo}`,
    ),
  );
  await setRunnerSize(org.owner.api, dto.id, size);
  if (limits) await seedProjectLimits(org.owner.api, org.id, dto.id, limits);
  const agent = AgentDto.parse(await ok(await org.owner.api.get(`/api/projects/${dto.id}/agent`), 200, 'agent'));
  await ok(
    await org.owner.api.put(`/api/agents/${agent.id}/credential`, {
      data: { type: 'api_key', value: `sk-ant-e2e-${randomBytes(8).toString('hex')}` },
    }),
    200,
    'set credential',
  );
  RuleDto.parse(
    await ok(
      await org.owner.api.post(`/api/projects/${dto.id}/rules`, {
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
  const project = { id: dto.id, name: dto.name };
  org.projects.push(project);
  return project;
}

/** Starts a run of the project on a new fake ticket (a comment through the webhook), and returns its id. */
async function startRun(org: Org, project: Project): Promise<string> {
  const repo = REPOS[org.projects.indexOf(project)] ?? REPO;
  const ticketNumber = randomInt(100_000, 1_000_000_000);
  await ok(
    await org.owner.api.post('/dev/fake/tickets', {
      data: { repoPath: repo, number: ticketNumber, kind: 'pr', title: `adm ${tag()}` },
    }),
    201,
    'fake ticket',
  );
  // A comment starts a run only as a provider user mapped to the owner (mapped once, by the owner).
  const as = await mappedAuthorOn(org.owner.api, project.id);
  const comment = CommentResult.parse(
    await ok(
      await org.owner.api.post('/dev/fake/comments', {
        data: {
          repoPath: repo,
          ticketNumber,
          body: '/e2e-run',
          deliver: 'webhook',
          projectId: project.id,
          author: as.providerLogin,
          authorId: as.providerUserId,
        },
      }),
      201,
      'fake comment',
    ),
  );
  expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();
  org.runs.push(comment.runId ?? '');
  return comment.runId ?? '';
}

/** The run holds its reservation: it started and is waiting for the person (`idle`). */
async function waitHeld(org: Org, runId: string): Promise<void> {
  await waitForStatus(org.owner.page, runId, 'idle', 120_000);
  expect((await runOf(org.owner.page, runId)).waitReason, 'a started run waits for nothing').toBeNull();
}

/** The run is still queued and names `reason`. */
async function waitQueued(org: Org, runId: string, reason: WaitReason): Promise<void> {
  await expect
    .poll(async () => (await runOf(org.owner.page, runId)).waitReason, {
      timeout: 60_000,
      message: `run ${runId} should wait for "${reason}"`,
    })
    .toBe(reason);
  expect((await runOf(org.owner.page, runId)).status).toBe('queued');
}

/** Cancels what is left and gives the limits back, so one spec run does not use up the platform's guarantees. */
async function teardown(org: Org | undefined): Promise<void> {
  if (!org) return;
  for (const runId of org.runs) await org.owner.api.post(`/api/runs/${runId}/cancel`).catch(() => null);
  // Wait until the reservations are really given back, so the next describe measures the platform at rest.
  for (const runId of org.runs) {
    await expect
      .poll(async () => (await runOf(org.owner.page, runId)).status, { timeout: 60_000 })
      .toMatch(/^(cancelled|succeeded|failed|timed_out|expired)$/)
      .catch(() => null);
  }
  for (const p of org.projects) {
    await seedProjectLimits(org.owner.api, org.id, p.id, limitsOf(NONE, NONE)).catch(() => null);
  }
  await seedOrgLimits(pa, org.id, limitsOf(NONE, NONE)).catch(() => null);
  await org.owner.ctx.close().catch(() => null);
}

const runNumber = async (org: Org, runId: string): Promise<number> => (await runOf(org.owner.page, runId)).number;

/** The run's row on the project's run list. */
async function listRow(org: Org, project: Project, runId: string) {
  const { page } = org.owner;
  const number = await runNumber(org, runId);
  await page.goto(`/o/${org.name}/p/${project.id}/runs`);
  const link = page.getByRole('link', { name: `Run ${number}`, exact: true });
  await expect(link).toBeVisible();
  return page.getByRole('row').filter({ has: link });
}

/** True when the stack has no platform total (both RESOURCE_POOL_* keys blank). */
async function platformUnset(): Promise<boolean> {
  const pool = PlatformResourcePoolSchema.parse(await ok(await pa.get('/api/platform/resource-pool'), 200, 'pool'));
  return pool.figures.cpu.maximum === null;
}

const STATE = join(tmpdir(), 'agentdesk-e2e-compat-running.json');

/** The "Waiting for capacity" notice on the run's detail page. */
async function noticeOf(org: Org, project: Project, runId: string) {
  const { page } = org.owner;
  await page.goto(`/o/${org.name}/p/${project.id}/runs/${await runNumber(org, runId)}`);
  return page.getByRole('status', { name: 'Waiting for capacity' });
}

/** The row of an org on /platform/capacity (the name cell also carries chips such as "No limits set yet"). */
const capacityRow = (page: Page, org: Org) => page.getByRole('listitem', { name: org.name, exact: true });

test.describe('BR-21: an org that existed before the deploy sits at 0 and 0', () => {
  test.describe.configure({ mode: 'serial' });
  let org: Org;
  let project: Project;
  let running = '';
  let paused = '';
  let queued = '';
  let fresh = '';

  test.beforeAll(async ({ browser }) => {
    test.skip(await platformUnset(), 'needs a stack that has a platform total: no run starts without one');
    org = await newOrg(browser, AMPLE_LIMITS);
    project = await newProject(org, UNIT);
    running = await startRun(org, project);
    await waitHeld(org, running);
    paused = await startRun(org, project);
    await waitHeld(org, paused);
    await ok(await org.owner.api.post(`/api/runs/${paused}/stop`), 202, 'stop');
    await waitForStatus(org.owner.page, paused, 'paused', 90_000);
    // What the deploy does to every existing org: its limits become 0 and 0 while its runs go on.
    await seedOrgLimits(pa, org.id, limitsOf(NONE, NONE));
    queued = await startRun(org, project);
  });
  test.afterAll(async () => teardown(org as Org | undefined));

  test('TC-21.1: the queued run shows "Blocked: no capacity allocated to this organization" and the running run keeps running', async () => {
    await waitQueued(org, queued, 'no_allocation_org');
    const notice = await noticeOf(org, project, queued);
    await expect(notice).toContainText('Blocked: no capacity allocated to this organization');
    await expect(await listRow(org, project, queued)).toContainText(
      'Blocked: no capacity allocated to this organization',
    );
    expect((await runOf(org.owner.page, running)).status, 'the running run is untouched').toBe('idle');
  });

  test('TC-21.2: a new run and a resumed run show the same reason and do not start', async () => {
    fresh = await startRun(org, project);
    await waitQueued(org, fresh, 'no_allocation_org');
    await ok(await org.owner.api.post(`/api/runs/${paused}/resume`), 204, 'resume');
    await waitQueued(org, paused, 'no_allocation_org');
    for (const runId of [fresh, paused]) {
      const notice = await noticeOf(org, project, runId);
      await expect(notice).toContainText('Blocked: no capacity allocated to this organization');
      expect((await runOf(org.owner.page, runId)).status).toBe('queued');
    }
  });

  test('TC-21.3: after a platform admin sets the org limits, the queued runs start', async ({ browser }) => {
    const ctx = await platformAdminContext(browser);
    try {
      const page = await ctx.newPage();
      await page.goto('/platform/capacity');
      await expect(page.getByRole('heading', { name: 'Capacity', level: 1 })).toBeVisible();
      await expect(capacityRow(page, org)).toContainText('No limits set yet');
      // Room for the running run and the three that wait: four units.
      const field = (dim: 'CPU (cores)' | 'Memory (GB)') =>
        page.getByRole('slider', { name: `${org.name} Maximum ${dim}`, exact: true });
      await field('CPU (cores)').fill(String(times(4).cpuMillicores));
      await field('Memory (GB)').fill(String(times(4).memoryMiB));
      await page.getByRole('button', { name: 'Review changes', exact: true }).click();
      await page
        .getByRole('dialog', { name: 'Review changes' })
        .getByRole('button', { name: 'Save all', exact: true })
        .click();
      await expect(page.getByText('Capacity saved', { exact: true })).toBeVisible();
    } finally {
      await ctx.close().catch(() => null);
    }
    for (const runId of [queued, fresh, paused]) await waitHeld(org, runId);
  });
});

test.describe('BR-24: a new org starts blocked until its limits are set', () => {
  test.describe.configure({ mode: 'serial' });
  let org: Org;
  let project: Project;
  let run = '';

  test.beforeAll(async ({ browser }) => {
    // No allocation row at all: the org is as `POST /api/platform/orgs` made it.
    org = await newOrg(browser, null);
    project = await newProject(org, UNIT);
  });
  test.afterAll(async () => teardown(org));

  test('TC-24.1: the Capacity row shows 0 and 0 with "No limits set yet", and the new org\'s run is blocked with the reason', async ({
    browser,
  }) => {
    test.skip(await platformUnset(), 'needs a platform total');
    const ctx = await platformAdminContext(browser);
    try {
      const page = await ctx.newPage();
      await page.goto('/platform/capacity');
      await expect(page.getByRole('heading', { name: 'Capacity', level: 1 })).toBeVisible();
      const row = capacityRow(page, org);
      await expect(row).toContainText('No limits set yet');
      for (const dim of ['Guaranteed', 'Maximum']) {
        await expect(page.getByRole('slider', { name: `${org.name} ${dim} CPU (cores)`, exact: true })).toHaveValue(
          '0',
        );
      }
    } finally {
      await ctx.close().catch(() => null);
    }
    run = await startRun(org, project);
    await waitQueued(org, run, 'no_allocation_org');
    const notice = await noticeOf(org, project, run);
    await expect(notice).toContainText('Blocked: no capacity allocated to this organization');
  });

  test('TC-24.2: once the org and the project have limits that fit a run, the blocked run starts', async () => {
    test.skip(await platformUnset(), 'needs a platform total');
    await seedOrgLimits(pa, org.id, limitsOf(NONE, times(2)));
    await seedProjectLimits(org.owner.api, org.id, project.id, limitsOf(NONE, times(2)));
    await waitHeld(org, run);
  });
});

test.describe('BR-28: a run that is running when the total is not set keeps running', () => {
  interface Saved {
    orgId: string;
    name: string;
    handle: string;
    projectId: string;
    runId: string;
  }

  test('TC-28.4 phase 1 (a stack with the total set): a run is started and left running for phase 2', async ({
    browser,
  }) => {
    test.skip(await platformUnset(), 'phase 1 needs a stack that has a total; phase 2 runs on the unset stack');
    const org = await newOrg(browser, AMPLE_LIMITS);
    try {
      const project = await newProject(org, UNIT);
      const runId = await startRun(org, project);
      await waitHeld(org, runId);
      org.runs.length = 0; // not cancelled: phase 2 needs it
      const saved: Saved = { orgId: org.id, name: org.name, handle: `${org.name}-own`, projectId: project.id, runId };
      await writeFile(STATE, JSON.stringify(saved));
    } finally {
      await org.owner.ctx.close().catch(() => null);
    }
  });

  test('TC-28.4 phase 2 (the restarted stack with the total unset): the run keeps running and shows no wait reason', async ({
    browser,
  }) => {
    test.skip(!(await platformUnset()), 'phase 2 needs a stack started with both RESOURCE_POOL_* keys blank');
    const saved = JSON.parse(await readFile(STATE, 'utf8').catch(() => 'null')) as Saved | null;
    test.skip(saved === null, 'needs the state file that phase 1 writes on the stack that has a total');
    if (saved === null) return;
    const ctx = await browser.newContext();
    try {
      const page = await signInAs(ctx, saved.handle);
      const seen: (WaitReason | null)[] = [];
      await expect
        .poll(
          async () => {
            const run = await runOf(page, saved.runId);
            seen.push(run.waitReason);
            return run.status;
          },
          { timeout: 180_000, intervals: [200, 500, 1000] },
        )
        .toBe('idle');
      expect(
        seen.filter((r) => r !== null),
        'the running run showed a wait reason',
      ).toEqual([]);
    } finally {
      await ctx.request.post(`/api/runs/${saved.runId}/cancel`).catch(() => null);
      await ctx.close().catch(() => null);
    }
  });
});
