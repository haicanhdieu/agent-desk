import { randomBytes, randomInt } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test';
import {
  AgentDto,
  InstallResponse,
  OrgResourceAllocationsResponse,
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
  AMPLE_LIMITS,
  API,
  CommentResult,
  REPO,
  asPlatformAdmin,
  createOrg,
  deskAgentUrl,
  inviteAndSignIn,
  ok,
  platformAdminContext,
  runOf,
  seedOrgLimits,
  seedProjectLimits,
  setRunnerSize,
  waitForStatus,
} from './helpers';

/*
 * Local end-to-end for borrowing, waiting order and lowered limits (spec 2026-12-01-hierarchical-resource-allocation-design.md
 * "E2E requirements": TC-13.1, TC-13.2, TC-14.1 to TC-14.3, TC-15.1, TC-15.2, TC-16.1 to TC-16.3).
 *
 * Every describe builds its own `e2e-adm-<rand>` orgs (orgs cannot be deleted) with projects, a runner size of one unit
 * (0.5 cores, 0.5 GB) and limits counted in units. A run that reaches `idle` holds its reservation until it is cancelled,
 * so the fake pod needs no other hold: cancelling a run is the "release". Every wait polls the run through the API (no
 * sleeps). The teardown cancels the runs and gives the limits back, so a spec run does not use up the platform's
 * guarantees. A describe that needs a guarantee the platform no longer has free skips itself.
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
  const comment = CommentResult.parse(
    await ok(
      await org.owner.api.post('/dev/fake/comments', {
        data: {
          repoPath: repo,
          ticketNumber,
          body: '/e2e-run',
          deliver: 'webhook',
          projectId: project.id,
          author: `${org.name}-own`,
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

/** The run is still queued and waits for room at some level (which level names the wait is not what the case checks). */
async function waitQueuedFull(org: Org, runId: string): Promise<void> {
  await expect
    .poll(async () => (await runOf(org.owner.page, runId)).waitReason, {
      timeout: 60_000,
      message: `run ${runId} should wait for room`,
    })
    .toMatch(/^(project|org|platform)_full$/);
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

async function pool() {
  return PlatformResourcePoolSchema.parse(await ok(await pa.get('/api/platform/resource-pool'), 200, 'pool'));
}

/** What the platform has left to reserve, in cpu millicores and memory MiB; null when the total is not set. */
async function platformFree(): Promise<ResourceVector | null> {
  const { cpu, memory } = (await pool()).figures;
  if (cpu.maximum === null || memory.maximum === null) return null;
  return { cpuMillicores: cpu.maximum - (cpu.reserved ?? 0), memoryMiB: memory.maximum - (memory.reserved ?? 0) };
}

/** True when the platform still has `need` of guarantee to give out (every org's guarantee stays on the platform for good). */
async function guaranteeRoom(need: ResourceVector): Promise<boolean> {
  const { cpu, memory } = (await pool()).figures;
  if (cpu.maximum === null || memory.maximum === null) return false;
  return cpu.maximum - cpu.guaranteed >= need.cpuMillicores && memory.maximum - memory.guaranteed >= need.memoryMiB;
}

/** An org owner's (or a project's) own meter and counters. */
async function projectFigures(org: Org, project: Project) {
  return ProjectResourcesSchema.parse(
    await ok(await org.owner.api.get(`/api/projects/${project.id}/resources`), 200, 'project resources'),
  );
}

/** Reserves what the platform has free, except `leave`, with one held run of a filler org (max = its run size, no guarantee). */
async function fillPlatform(browser: Browser, leave: ResourceVector): Promise<Org> {
  const free = await platformFree();
  const size = {
    cpuMillicores: (free?.cpuMillicores ?? 0) - leave.cpuMillicores,
    memoryMiB: (free?.memoryMiB ?? 0) - leave.memoryMiB,
  };
  expect(size.cpuMillicores, 'the platform has cpu to fill').toBeGreaterThan(0);
  expect(size.memoryMiB, 'the platform has memory to fill').toBeGreaterThan(0);
  const filler = await newOrg(browser, limitsOf(NONE, size));
  const project = await newProject(filler, size, limitsOf(NONE, size));
  await waitHeld(filler, await startRun(filler, project));
  await expect.poll(async () => platformFree(), { timeout: 60_000 }).toEqual(leave);
  return filler;
}

/** The unit-sized caps of the borrowing org: guarantee 3, maximum 3; P1 guarantee 1, maximum 3; P2 guarantee 2, maximum 2. */
async function newBorrowingOrg(browser: Browser): Promise<{ org: Org; p1: Project; p2: Project }> {
  const org = await newOrg(browser, limitsOf(times(3), times(3)));
  const p1 = await newProject(org, UNIT, limitsOf(times(1), times(3)));
  const p2 = await newProject(org, UNIT, limitsOf(times(2), times(2)));
  return { org, p1, p2 };
}

async function startHeld(org: Org, project: Project, n = 1): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const runId = await startRun(org, project);
    await waitHeld(org, runId);
    ids.push(runId);
  }
  return ids;
}

test.describe('BR-14: a project borrows its idle sibling capacity', () => {
  test.describe.configure({ mode: 'serial' });
  let setup: Awaited<ReturnType<typeof newBorrowingOrg>>;

  test.beforeAll(async ({ browser }) => {
    test.skip(!(await guaranteeRoom(times(3))), 'needs 3 runs of free platform guarantee');
    setup = await newBorrowingOrg(browser);
  });
  test.afterAll(async () => teardown(setup?.org));

  test('TC-14.1: the second run of P1 starts on P2 idle capacity, and the usage shows Borrowed above 0 for P1 and its row', async () => {
    const { org, p1 } = setup;
    await startHeld(org, p1, 2);
    const figures = await projectFigures(org, p1);
    expect(figures.cpu.borrowed, 'P1 borrows the second run').toBe(UNIT.cpuMillicores);
    expect(figures.memory.borrowed).toBe(UNIT.memoryMiB);

    const { page } = org.owner;
    await page.goto(`${deskAgentUrl(org.name, p1.id)}?tab=limits`);
    await expect(page.getByRole('meter', { name: meterName('CPU', figures.cpu) }).first()).toBeVisible();

    await page.goto(`/o/${org.name}/settings/resources`);
    const row = page.getByRole('row').filter({ has: page.getByRole('rowheader', { name: p1.name, exact: true }) });
    await expect(row).toContainText(`${cores(UNIT.cpuMillicores)} CPU · ${gb(UNIT.memoryMiB)} GB`);
    const rows = OrgResourceAllocationsResponse.parse(
      await ok(await org.owner.api.get(`/api/orgs/${org.id}/resource-allocations`), 200, 'allocations'),
    );
    expect(rows.find((r) => r.projectId === p1.id)?.figures.borrowed?.cpu).toBe(UNIT.cpuMillicores);
  });

  test('TC-14.2: P1 at its Maximum holds the next run, naming the project as full', async () => {
    const { org, p1 } = setup;
    await startHeld(org, p1, 1);
    const extra = await startRun(org, p1);
    await waitQueued(org, extra, 'project_full');
    await expect(await listRow(org, p1, extra)).toContainText('Waiting for capacity: project is full');
  });
});

test.describe('BR-14: a project does not borrow capacity that is in use', () => {
  let setup: Awaited<ReturnType<typeof newBorrowingOrg>>;

  test.beforeAll(async ({ browser }) => {
    test.skip(!(await guaranteeRoom(times(3))), 'needs 3 runs of free platform guarantee');
    setup = await newBorrowingOrg(browser);
  });
  test.afterAll(async () => teardown(setup?.org));

  test('TC-14.3: with the P2 guarantee in use, the second run of P1 waits and Borrowed stays 0', async () => {
    const { org, p1, p2 } = setup;
    await startHeld(org, p2, 2);
    await startHeld(org, p1, 1);
    const second = await startRun(org, p1);
    await waitQueued(org, second, 'org_full');
    const figures = await projectFigures(org, p1);
    expect(figures.cpu.borrowed).toBe(0);
    expect(figures.memory.borrowed).toBe(0);
    await expect(await listRow(org, p1, second)).toContainText('Waiting for capacity: organization is full');
  });
});

test.describe('BR-15: a lender that needs its guarantee back gets it', () => {
  let org: Org;
  let p1: Project;
  let p2: Project;
  let held: string[] = [];
  let lenderRun = '';
  let further = '';

  test.beforeAll(async ({ browser }) => {
    test.skip(!(await guaranteeRoom(times(2))), 'needs 2 runs of free platform guarantee');
    org = await newOrg(browser, limitsOf(times(2), times(2)));
    p1 = await newProject(org, UNIT, limitsOf(times(1), times(2)));
    p2 = await newProject(org, UNIT, limitsOf(times(1), times(1)));
  });
  test.afterAll(async () => teardown(org));
  test.describe.configure({ mode: 'serial' });

  test('TC-15.1: P1 runs two runs (one borrowed), P2 queues for its guarantee, and a further P1 run waits with the two running untouched', async () => {
    held = await startHeld(org, p1, 2);
    lenderRun = await startRun(org, p2);
    await waitQueued(org, lenderRun, 'org_full');
    further = await startRun(org, p1);
    await waitQueued(org, further, 'project_full');
    await expect(await listRow(org, p1, further)).toContainText('Waiting for capacity');
    for (const runId of held)
      expect((await runOf(org.owner.page, runId)).status, 'a running run is untouched').toBe('idle');
  });

  test('TC-15.2: when one P1 run ends, the P2 run starts first and the remaining borrowed P1 run is untouched', async () => {
    const [ended, remaining] = held;
    await release(org, ended ?? '');
    await waitHeld(org, lenderRun);
    expect((await runOf(org.owner.page, remaining ?? '')).status, 'the remaining P1 run keeps running').toBe('idle');
    await waitQueuedFull(org, further);
  });
});

test.describe('BR-13: who starts first when capacity frees', () => {
  let filler: Org | undefined;
  let orgA: Org | undefined;
  let orgB: Org | undefined;
  let projectB: Project;
  let olderB = '';
  let newerB = '';
  let runA = '';

  test.beforeAll(async ({ browser }) => {
    const free = await platformFree();
    test.skip(
      free === null || free.cpuMillicores <= UNIT.cpuMillicores || free.memoryMiB <= UNIT.memoryMiB,
      'needs a platform total with more than one run of room',
    );
    test.skip(!(await guaranteeRoom(times(1))), 'needs 1 run of free platform guarantee');
    // The platform keeps one run of room, which org B's first run takes: the platform is full.
    filler = await fillPlatform(browser, times(1));
    orgA = await newOrg(browser, limitsOf(times(1), times(2)));
    const projectA = await newProject(orgA, UNIT, limitsOf(times(1), times(2)));
    orgB = await newOrg(browser, limitsOf(NONE, times(2)));
    projectB = await newProject(orgB, UNIT, limitsOf(NONE, times(2)));
    const [holder] = await startHeld(orgB, projectB, 1);
    expect(holder).toBeTruthy();
    olderB = await startRun(orgB, projectB);
    await waitQueued(orgB, olderB, 'platform_full');
    runA = await startRun(orgA, projectA);
    await waitQueued(orgA, runA, 'platform_full');
    await release(orgB, holder ?? '');
  });
  test.afterAll(async () => {
    await teardown(orgA);
    await teardown(orgB);
    await teardown(filler);
  });
  test.describe.configure({ mode: 'serial' });

  test("TC-13.1: org A's newer run inside its guarantee starts before org B's older borrowed run", async () => {
    if (!orgA || !orgB) throw new Error('setup did not run');
    await waitHeld(orgA, runA);
    expect((await runOf(orgB.owner.page, olderB)).status, "org B's older run is still queued").toBe('queued');
  });

  test('TC-13.2: of two queued runs past the guarantee in one project, the older starts first', async () => {
    if (!orgA || !orgB) throw new Error('setup did not run');
    newerB = await startRun(orgB, projectB);
    await waitQueued(orgB, newerB, 'platform_full');
    await release(orgA, runA);
    await waitHeld(orgB, olderB);
    expect((await runOf(orgB.owner.page, newerB)).status, 'the newer run keeps waiting').toBe('queued');
  });
});

test.describe('BR-16: lowering a limit below what is reserved', () => {
  test.describe.configure({ mode: 'serial' });

  test.describe('an org admin lowers a project Maximum', () => {
    let org: Org;
    let project: Project;
    let running: string[] = [];

    test.beforeAll(async ({ browser }) => {
      org = await newOrg(browser, AMPLE_LIMITS);
      project = await newProject(org, UNIT, limitsOf(NONE, times(2)));
      running = await startHeld(org, project, 2);
    });
    test.afterAll(async () => teardown(org));

    test('TC-16.1: the saved lower Maximum shows the note, both runs keep running and the new run waits', async () => {
      const { page } = org.owner;
      await page.goto(`/o/${org.name}/settings/resources`);
      const field = (dim: 'CPU (cores)' | 'Memory (GB)') =>
        page.getByRole('textbox', { name: `${project.name} Maximum ${dim}`, exact: true });
      await expect(field('CPU (cores)')).toBeVisible();
      await field('CPU (cores)').fill(cores(UNIT.cpuMillicores));
      await field('Memory (GB)').fill(gb(UNIT.memoryMiB));
      await page.getByRole('button', { name: 'Save changes', exact: true }).click();
      await expect(page.getByText('Applies to new runs. Running runs keep their reservation.').first()).toBeVisible();

      for (const runId of running) expect((await runOf(page, runId)).status).toBe('idle');
      const next = await startRun(org, project);
      await waitQueued(org, next, 'project_full');
      await expect(await listRow(org, project, next)).toContainText('Waiting for capacity');
    });

    test('TC-16.2: a Maximum of 0 leaves Available at 0, keeps the running runs and blocks new runs with the reason', async () => {
      await seedProjectLimits(org.owner.api, org.id, project.id, limitsOf(NONE, NONE));
      const figures = await projectFigures(org, project);
      expect(figures.cpu.available).toBe(0);
      expect(figures.memory.available).toBe(0);
      for (const runId of running) expect((await runOf(org.owner.page, runId)).status).toBe('idle');

      const blocked = await startRun(org, project);
      await waitQueued(org, blocked, 'no_allocation_project');
      const { page } = org.owner;
      await page.goto(`/o/${org.name}/p/${project.id}/runs/${await runNumber(org, blocked)}`);
      await expect(page.getByRole('status', { name: 'Waiting for capacity' })).toContainText(
        'Blocked: no capacity allocated to this project',
      );
    });
  });

  test.describe('a platform admin lowers an org Maximum', () => {
    let org: Org;
    let running: string[] = [];

    test.beforeAll(async ({ browser }) => {
      org = await newOrg(browser, AMPLE_LIMITS);
      const project = await newProject(org, UNIT);
      running = await startHeld(org, project, 2);
    });
    test.afterAll(async () => teardown(org));

    test("TC-16.3: the saved lower org Maximum shows the note, the org's runs continue and a new run waits", async ({
      browser,
    }) => {
      const ctx = await platformAdminContext(browser);
      try {
        const page = await ctx.newPage();
        await page.goto('/platform/capacity');
        await expect(page.getByRole('heading', { name: 'Capacity', level: 1 })).toBeVisible();
        const field = (dim: 'CPU (cores)' | 'Memory (GB)') =>
          page.getByRole('textbox', { name: `${org.name} Maximum ${dim}`, exact: true });
        await expect(field('CPU (cores)')).toBeVisible();
        await field('CPU (cores)').fill(cores(UNIT.cpuMillicores));
        await field('Memory (GB)').fill(gb(UNIT.memoryMiB));
        await page.getByRole('button', { name: 'Review changes', exact: true }).click();
        await page
          .getByRole('dialog', { name: 'Review changes' })
          .getByRole('button', { name: 'Save all', exact: true })
          .click();
        await expect(page.getByText('Applies to new runs. Running runs keep their reservation.').first()).toBeVisible();
      } finally {
        await ctx.close().catch(() => null);
      }

      for (const runId of running) expect((await runOf(org.owner.page, runId)).status).toBe('idle');
      const project = org.projects[0];
      expect(project, 'the org has a project').toBeTruthy();
      const next = await startRun(org, project as Project);
      await waitQueuedFull(org, next);
    });
  });
});
