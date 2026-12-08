import { randomBytes, randomInt } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test';
import {
  AgentDto,
  InstallResponse,
  OrgResourcesSchema,
  PlatformResourcePoolSchema,
  ProjectDto,
  ProjectResourcesSchema,
  RuleDto,
  type AllocationLimits,
  type DimensionFigures,
  type ResourceVector,
  type RunnerSize,
  type WaitReason,
} from '@agentdesk/contracts';
import {
  exclusivePlatform,
  AMPLE_LIMITS,
  API,
  CommentResult,
  REPO,
  asPlatformAdmin,
  createOrg,
  deskAgentUrl,
  inviteAndSignIn,
  mappedAuthorOn,
  ok,
  platformAdminContext,
  runOf,
  seedOrgLimits,
  seedProjectLimits,
  setRunnerSize,
  waitForStatus,
} from './helpers';

exclusivePlatform();

/*
 * Local end-to-end for admission (spec 2026-12-01-hierarchical-resource-allocation-design.md "E2E requirements":
 * TC-9.6, TC-10.1, TC-10.2, TC-11.1, TC-11.2, TC-19.4, TC-27.2, TC-29.4, TC-30.4).
 *
 * Every describe builds its own `e2e-adm-<rand>` org (orgs cannot be deleted) with a project, a runner size of one
 * unit (0.5 cores, 0.5 GB) and limits counted in units. A run that reaches `idle` holds its reservation until it is
 * cancelled, so the fake pod needs no other hold: cancelling a run is the "release". Every wait polls the run through
 * the API (no sleeps). The teardown cancels the runs and gives the org's limits back.
 */
test.describe.configure({ timeout: 300_000, mode: 'default' });

/** One run's reservation. */
const UNIT: RunnerSize = { cpuMillicores: 500, memoryMiB: 512 };
const REPOS = [REPO, 'dev/demo-2', 'dev/demo-3'];
const times = (n: number): ResourceVector => ({ cpuMillicores: UNIT.cpuMillicores * n, memoryMiB: UNIT.memoryMiB * n });
const NONE = times(0);
const limitsOf = (guaranteed: ResourceVector, maximum: ResourceVector): AllocationLimits => ({
  cpu: { guaranteed: guaranteed.cpuMillicores, maximum: maximum.cpuMillicores },
  memory: { guaranteed: guaranteed.memoryMiB, maximum: maximum.memoryMiB },
});
const cores = (millicores: number): string => String(Math.round((millicores / 1000) * 100) / 100);
const gb = (mib: number): string => String(Math.round((mib / 1024) * 100) / 100);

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
async function newOrg(browser: Browser, limits: AllocationLimits): Promise<Org> {
  const name = `e2e-adm-${tag()}`;
  const created = await createOrg(pa, name, name);
  await seedOrgLimits(pa, created.id, limits);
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

/** Cancels a run (its reservation is released with it). */
async function release(org: Org, runId: string): Promise<void> {
  await ok(await org.owner.api.post(`/api/runs/${runId}/cancel`), 202, 'cancel');
  await waitForStatus(org.owner.page, runId, 'cancelled', 90_000);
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

/** The text of a meter as the UI builds it from the figures the API serves. */
function meterName(label: 'CPU' | 'Memory', f: DimensionFigures): string {
  const show = label === 'CPU' ? cores : gb;
  const unit = label === 'CPU' ? 'cores' : 'GB';
  return `${label}: ${show(f.reserved ?? 0)} of ${show(f.maximum)} ${unit} running now, ${show(f.borrowed ?? 0)} ${unit} borrowed, ${show(f.available ?? 0)} ${unit} available`;
}

async function orgFigures(org: Org) {
  return OrgResourcesSchema.parse(
    await ok(await org.owner.api.get(`/api/orgs/${org.id}/resources`), 200, 'org resources'),
  );
}

async function pool() {
  return PlatformResourcePoolSchema.parse(await ok(await pa.get('/api/platform/resource-pool'), 200, 'pool'));
}

/** What the platform has left to reserve, in cpu millicores and memory MiB; null when the total is not set. */
async function platformFree(): Promise<ResourceVector | null> {
  const { cpu, memory } = (await pool()).figures;
  if (cpu.maximum === null || memory.maximum === null) return null;
  return { cpuMillicores: cpu.maximum - (cpu.reserved ?? 0), memoryMiB: memory.maximum - (memory.reserved ?? 0) };
}

test.describe('BR-9 and BR-11: a project that fits two runs holds the third', () => {
  test.describe.configure({ mode: 'serial' });
  let org: Org;
  let project: Project;
  const runs: string[] = [];

  test.beforeAll(async ({ browser }) => {
    org = await newOrg(browser, AMPLE_LIMITS);
    project = await newProject(org, UNIT, limitsOf(NONE, times(2)));
  });
  test.afterAll(async () => teardown(org));

  test('TC-9.6: "Runs at once" is 2, two of three runs start and the third stays queued', async () => {
    const { page } = org.owner;
    await page.goto(`${deskAgentUrl(org.name, project.id)}?tab=limits`);
    await expect(page.getByRole('heading', { level: 1, name: 'Limits', exact: true })).toBeVisible();
    await expect(page.getByLabel('Runs at once', { exact: true })).toHaveText('2');

    for (let i = 0; i < 2; i++) {
      const runId = await startRun(org, project);
      runs.push(runId);
      await waitHeld(org, runId);
    }
    const third = await startRun(org, project);
    runs.push(third);
    await waitQueued(org, third, 'project_full');

    const thirdRow = await listRow(org, project, third);
    await expect(thirdRow).toContainText('Waiting for capacity');
    for (const started of runs.slice(0, 2)) {
      await expect(await listRow(org, project, started)).not.toContainText('Waiting for capacity');
    }
  });

  test('TC-11.1: the third run names the project as the full level on the run list and the run detail', async () => {
    const third = runs[2] ?? '';
    const row = await listRow(org, project, third);
    await expect(row).toContainText('Waiting for capacity: project is full');
    const { page } = org.owner;
    await page.goto(`/o/${org.name}/p/${project.id}/runs/${await runNumber(org, third)}`);
    await expect(page.getByRole('status', { name: 'Waiting for capacity' })).toContainText(
      'Waiting for capacity: project is full',
    );
    expect((await runOf(page, third)).status).toBe('queued');
  });

  test('TC-11.2: when one of the two running runs ends, the third run starts', async () => {
    await release(org, runs[0] ?? '');
    await waitHeld(org, runs[2] ?? '');
  });
});

test.describe('BR-10: a run that fits starts without waiting', () => {
  test.describe.configure({ mode: 'serial' });
  let org: Org;
  let project: Project;
  let first = '';

  test.beforeAll(async ({ browser }) => {
    org = await newOrg(browser, AMPLE_LIMITS);
    project = await newProject(org, UNIT, limitsOf(NONE, times(2)));
  });
  test.afterAll(async () => teardown(org));

  /** Starts a run and records every wait reason it shows until it has started: there must be none. */
  async function startAndWatch(): Promise<string> {
    const runId = await startRun(org, project);
    const seen: (WaitReason | null)[] = [];
    await expect
      .poll(
        async () => {
          const run = await runOf(org.owner.page, runId);
          if (run.status === 'queued') seen.push(run.waitReason);
          return run.status;
        },
        { timeout: 120_000, intervals: [100, 200, 500] },
      )
      .not.toBe('queued');
    expect(
      seen.filter((r) => r !== null),
      'the run showed a wait reason before it started',
    ).toEqual([]);
    await waitHeld(org, runId);
    return runId;
  }

  test('TC-10.1: a run of a project with room goes from queued to starting without a "Waiting for capacity" reason', async () => {
    first = await startAndWatch();
    await expect(await listRow(org, project, first)).not.toContainText('Waiting for capacity');
  });

  test('TC-10.2: with one run active and room for exactly one more, the next run starts without waiting', async () => {
    expect((await runOf(org.owner.page, first)).status, 'the first run is still active').toBe('idle');
    const second = await startAndWatch();
    await expect(await listRow(org, project, second)).not.toContainText('Waiting for capacity');
  });
});

test.describe('BR-27: a project without limits uses its org maximum', () => {
  let org: Org | undefined;
  test.afterAll(async () => teardown(org));

  test('TC-27.2: a run in a project with no limits of its own starts within the org capacity', async ({ browser }) => {
    org = await newOrg(browser, limitsOf(NONE, times(4)));
    const project = await newProject(org, UNIT);
    const figures = ProjectResourcesSchema.parse(
      await ok(await org.owner.api.get(`/api/projects/${project.id}/resources`), 200, 'project resources'),
    );
    expect(figures.cpu.guaranteed, 'no guarantee of its own').toBe(0);
    expect(figures.cpu.maximum, "the org's maximum").toBe(times(4).cpuMillicores);
    const runId = await startRun(org, project);
    await waitHeld(org, runId);
  });
});

test.describe('BR-29 and BR-30: the figures follow a run', () => {
  test.describe.configure({ mode: 'serial' });
  let org: Org;
  let project: Project;

  test.beforeAll(async ({ browser }) => {
    org = await newOrg(browser, limitsOf(NONE, times(4)));
    project = await newProject(org, UNIT);
  });
  test.afterAll(async () => teardown(org));

  test('TC-29.4: the org Running now rises by the run size and Available falls by it, and both return when it ends', async () => {
    const before = await orgFigures(org);
    expect(before.cpu.reserved).toBe(0);
    const runId = await startRun(org, project);
    await waitHeld(org, runId);
    const during = await orgFigures(org);
    expect(during.cpu.reserved).toBe(UNIT.cpuMillicores);
    expect(during.memory.reserved).toBe(UNIT.memoryMiB);
    expect(during.cpu.available).toBe((before.cpu.available ?? 0) - UNIT.cpuMillicores);
    expect(during.memory.available).toBe((before.memory.available ?? 0) - UNIT.memoryMiB);

    const { page } = org.owner;
    await page.goto(`/o/${org.name}/settings/resources`);
    await expect(page.getByRole('meter', { name: meterName('CPU', during.cpu) }).first()).toBeVisible();
    await expect(page.getByRole('meter', { name: meterName('Memory', during.memory) }).first()).toBeVisible();

    await release(org, runId);
    await expect.poll(async () => (await orgFigures(org)).cpu.reserved, { timeout: 60_000 }).toBe(0);
    const after = await orgFigures(org);
    expect(after.cpu.available).toBe(before.cpu.available);
    expect(after.memory.available).toBe(before.memory.available);
  });

  test('TC-30.4: the platform pool Running now rises by the run size and Available falls by it, and both return when it ends', async ({
    browser,
  }) => {
    test.skip((await platformFree()) === null, 'needs a platform total');
    const before = (await pool()).figures;
    const runId = await startRun(org, project);
    await waitHeld(org, runId);
    const during = (await pool()).figures;
    expect((during.cpu.reserved ?? 0) - (before.cpu.reserved ?? 0)).toBe(UNIT.cpuMillicores);
    expect((during.memory.reserved ?? 0) - (before.memory.reserved ?? 0)).toBe(UNIT.memoryMiB);
    expect((before.cpu.available ?? 0) - (during.cpu.available ?? 0)).toBe(UNIT.cpuMillicores);
    expect((before.memory.available ?? 0) - (during.memory.available ?? 0)).toBe(UNIT.memoryMiB);

    const adminCtx = await platformAdminContext(browser);
    try {
      const page = await adminCtx.newPage();
      await page.goto('/platform/capacity');
      await expect(
        page
          .getByRole('meter', { name: meterName('CPU', { ...during.cpu, maximum: during.cpu.maximum ?? 0 }) })
          .first(),
      ).toBeVisible();
    } finally {
      await adminCtx.close().catch(() => null);
    }

    await release(org, runId);
    await expect.poll(async () => (await pool()).figures.cpu.reserved, { timeout: 60_000 }).toBe(before.cpu.reserved);
    const after = (await pool()).figures;
    expect(after.cpu.available).toBe(before.cpu.available);
    expect(after.memory.available).toBe(before.memory.available);
  });
});

test.describe('BR-29: the org figures hold only the org own runs', () => {
  let orgA: Org | undefined;
  let orgB: Org | undefined;
  test.afterAll(async () => {
    await teardown(orgA);
    await teardown(orgB);
  });

  test("TC-29.6: org A's figures exclude org B's run", async ({ browser }) => {
    orgA = await newOrg(browser, limitsOf(NONE, times(4)));
    orgB = await newOrg(browser, limitsOf(NONE, times(4)));
    const projectB = await newProject(orgB, UNIT);
    const before = await orgFigures(orgA);
    expect(before.cpu.reserved).toBe(0);

    await waitHeld(orgB, await startRun(orgB, projectB));
    const runOrg = orgB;
    if (!runOrg) throw new Error('org B was not created');
    await expect
      .poll(async () => (await orgFigures(runOrg)).cpu.reserved, { timeout: 60_000 })
      .toBe(UNIT.cpuMillicores);

    const during = await orgFigures(orgA);
    expect(during.cpu.reserved).toBe(0);
    expect(during.memory.reserved).toBe(0);
    expect(during.cpu.available).toBe(before.cpu.available);
    expect(during.memory.available).toBe(before.memory.available);

    const { page } = orgA.owner;
    await page.goto(`/o/${orgA.name}/settings/resources`);
    await expect(page.getByRole('meter', { name: meterName('CPU', during.cpu) }).first()).toBeVisible();
    expect(await page.locator('body').innerText(), "no trace of org B's name").not.toContain(orgB.name);
  });
});

test.describe('BR-19: a waiting run names the full level only', () => {
  let filler: Org | undefined;
  let org: Org | undefined;
  test.afterAll(async () => {
    await teardown(org);
    await teardown(filler);
  });

  test("TC-19.4: a member of org A who opens a run waiting for a platform full of org B's runs sees the level and nothing of org B", async ({
    browser,
  }) => {
    const free = await platformFree();
    test.skip(free === null, 'needs a platform total');
    expect(free?.cpuMillicores, 'the platform has cpu room').toBeGreaterThan(0);
    expect(free?.memoryMiB, 'the platform has memory room').toBeGreaterThan(0);
    const size = free ?? times(0);

    // Org B fills what the platform has left with one held run.
    filler = await newOrg(browser, limitsOf(NONE, size));
    const bigProject = await newProject(filler, size, limitsOf(NONE, size));
    await waitHeld(filler, await startRun(filler, bigProject));
    await expect.poll(async () => (await platformFree())?.cpuMillicores, { timeout: 60_000 }).toBe(0);

    org = await newOrg(browser, AMPLE_LIMITS);
    const project = await newProject(org, UNIT);
    const runId = await startRun(org, project);
    await waitQueued(org, runId, 'platform_full');

    const memberCtx = await browser.newContext();
    try {
      const member = await memberCtx.newPage();
      await inviteAndSignIn(member, pa, org.id, `${org.name}-mem`, 'member', { type: 'org' });
      const number = await runNumber(org, runId);
      await member.goto(`/o/${org.name}/p/${project.id}/runs/${number}`);
      const notice = member.getByRole('status', { name: 'Waiting for capacity' });
      await expect(notice).toContainText('Waiting for capacity: platform is full');
      const text = await member.locator('body').innerText();
      expect(text, "no trace of org B's name").not.toContain(filler.name);
      const api = await memberCtx.request.get(`/api/runs/${runId}`);
      expect(api.status()).toBe(200);
      const body = await api.text();
      expect(body, "the run's own answer holds nothing of org B").not.toContain(filler.id);
      expect(body).not.toContain(filler.name);
    } finally {
      await memberCtx.close().catch(() => null);
    }
  });
});
