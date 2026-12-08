import { randomBytes, randomInt } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test';
import {
  AgentDto,
  InstallResponse,
  ProjectDto,
  RuleDto,
  type AllocationLimits,
  type ResourceVector,
  type RunnerSize,
  type WaitReason,
} from '@agentdesk/contracts';
import {
  API,
  CommentResult,
  REPO,
  asPlatformAdmin,
  createOrg,
  lifecycleTexts,
  mappedAuthorOn,
  ok,
  inviteAndSignIn,
  runOf,
  seedOrgLimits,
  seedProjectLimits,
  setRunnerSize,
  touchPodFile,
  waitForStatus,
} from './helpers';

/*
 * Local end-to-end for runs that come back (spec 2026-12-01-hierarchical-resource-allocation-design.md "E2E requirements":
 * TC-18.1 to TC-18.5): a paused run that is resumed waits when the org is full and starts when it has room, while a pod
 * crash restart and the reopen of a finished run never wait.
 *
 * Each describe builds its own `e2e-adm-<rand>` org (orgs cannot be deleted) with one or two projects, a runner size of
 * one unit (0.5 cores, 0.5 GB) and an org Maximum counted in units (the projects have no limits of their own, so they
 * use the org's). A run that reaches `idle` holds its reservation until it is cancelled or stopped, so the fake pod needs
 * no other hold. Waits poll the run through the API (no sleeps). The teardown cancels the runs and gives the limits back.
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
async function newProject(
  org: Org,
  size: RunnerSize,
  limits?: AllocationLimits,
  prompt = 'Reply with one short sentence.',
): Promise<Project> {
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
          prompt,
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

/** Polls until the run has `status`, and returns every wait reason it showed on the way (null for none). */
async function reasonsUntil(
  org: Org,
  runId: string,
  status: string,
  timeout = 120_000,
): Promise<(WaitReason | null)[]> {
  const seen: (WaitReason | null)[] = [];
  await expect
    .poll(
      async () => {
        const run = await runOf(org.owner.page, runId);
        seen.push(run.waitReason);
        return run.status;
      },
      { timeout, intervals: [100, 200, 500] },
    )
    .toBe(status);
  return seen;
}

const shown = (reasons: (WaitReason | null)[]): WaitReason[] => reasons.filter((r): r is WaitReason => r !== null);

test.describe('BR-18: a resumed run waits for room, a crash restart does not', () => {
  test.describe.configure({ mode: 'serial' });
  let org: Org;
  let project: Project;
  let r1 = '';
  let r2 = '';
  let r3 = '';

  test.beforeAll(async ({ browser }) => {
    org = await newOrg(browser, limitsOf(NONE, times(2)));
    project = await newProject(org, UNIT);
    r1 = await startRun(org, project);
    await waitHeld(org, r1);
    r2 = await startRun(org, project);
    await waitHeld(org, r2);
    // Stop r1: it pauses and gives its unit back. Then r3 takes that unit: the org is full again.
    await ok(await org.owner.api.post(`/api/runs/${r1}/stop`), 202, 'stop');
    await waitForStatus(org.owner.page, r1, 'paused', 90_000);
    r3 = await startRun(org, project);
    await waitHeld(org, r3);
  });
  test.afterAll(async () => teardown(org));

  test('TC-18.1: a paused run resumed while the org is full shows queued with "Waiting for capacity"', async () => {
    await ok(await org.owner.api.post(`/api/runs/${r1}/resume`), 204, 'resume');
    // The project has no limits of its own, so the org is full too, and the largest full level is named first.
    await waitQueued(org, r1, 'org_full');
    await expect(await listRow(org, project, r1)).toContainText('Waiting for capacity: organization is full');
  });

  test('TC-18.2: when a running run ends, the resumed run starts', async () => {
    await release(org, r2);
    await waitHeld(org, r1);
  });

  test('TC-18.3: with the org full, a run whose pod crashes restarts at once and never shows "Waiting for capacity"', async () => {
    // r1 and r3 hold the org's two units (the project has no limits of its own, so it is the org Maximum that is full, named as the project's). Kill r3's pod: it resumes by itself.
    expect((await runOf(org.owner.page, r3)).status).toBe('idle');
    await touchPodFile(r3, 'hardkill');
    await expect
      .poll(async () => (await lifecycleTexts(org.owner.page, r3)).some((t) => /Resuming automatically/.test(t)), {
        timeout: 120_000,
      })
      .toBe(true);
    const seen = await reasonsUntil(org, r3, 'idle', 180_000);
    expect(shown(seen), 'the restart showed a wait reason').toEqual([]);
  });

  test('TC-18.5: with room free, a resumed run goes to starting without waiting', async () => {
    await release(org, r3);
    await ok(await org.owner.api.post(`/api/runs/${r1}/stop`), 202, 'stop');
    await waitForStatus(org.owner.page, r1, 'paused', 90_000);
    await ok(await org.owner.api.post(`/api/runs/${r1}/resume`), 204, 'resume');
    const seen = await reasonsUntil(org, r1, 'idle');
    expect(shown(seen), 'the resume showed a wait reason').toEqual([]);
  });
});

test.describe('BR-18: a finished run reopens while the org is full', () => {
  let org: Org;

  test.beforeAll(async ({ browser }) => {
    org = await newOrg(browser, limitsOf(NONE, times(1)));
  });
  test.afterAll(async () => teardown(org));

  test('TC-18.4: with the org full, reopening a finished run succeeds at once and never waits', async () => {
    const live = await newProject(org, UNIT);
    const finishing = await newProject(org, UNIT, undefined, 'Reply with one short sentence. --fake-done');
    // The finishing run takes the org's one unit, is finished (the unit is given back, the session is kept), then the live run takes it.
    const done = await startRun(org, finishing);
    await waitForStatus(org.owner.page, done, 'done', 120_000);
    await ok(await org.owner.api.post(`/api/runs/${done}/finish`), 202, 'finish');
    await waitForStatus(org.owner.page, done, 'succeeded', 90_000);
    const holder = await startRun(org, live);
    await waitHeld(org, holder);
    await expect
      .poll(async () => (await runOf(org.owner.page, done)).sessionExpiresAt, { timeout: 30_000 })
      .not.toBeNull();

    const queued = await startRun(org, live);
    // The org's one unit is held, so the org is full as well as the project: the largest full level is named first.
    await waitQueued(org, queued, 'org_full');
    await ok(await org.owner.api.post(`/api/runs/${done}/resume`), 204, 'reopen');
    const seen: (WaitReason | null)[] = [];
    // The reopened run is `done` with its session open (ADR 0032); it shows no wait reason on the way.
    await expect
      .poll(
        async () => {
          const run = await runOf(org.owner.page, done);
          seen.push(run.waitReason);
          return run.status === 'done' && run.reopenedAt !== null;
        },
        { timeout: 120_000, intervals: [100, 200, 500] },
      )
      .toBe(true);
    expect(shown(seen), 'the reopen showed a wait reason').toEqual([]);
  });
});
