import { randomBytes, randomInt } from 'node:crypto';
import { expect, test, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import pg from 'pg';
import { z } from 'zod';
import { AgentDto, RuleDto, type RunDto } from '@agentdesk/contracts';
import {
  AMPLE_LIMITS,
  API,
  addFakeBoardTicket,
  asPlatformAdmin,
  commentOnFakeBoard,
  createOrg,
  createProjectWith,
  inviteAndSignIn,
  mapProviderUser,
  newProviderUser,
  ok,
  providerNameOf,
  runHeader,
  runOf,
  seedOrgLimits,
  seedProjectLimits,
  setRunnerSize,
} from './helpers';
import { REPO_P1 } from './rbac-cast';

/*
 * Local end-to-end for ids as the provider gives them (ADR-0105: BR-42). A run of a project whose board
 * is `fake-board` shows its ticket as `FB-<n>` and its change request as `#<n>`, each with a link to the provider
 * ("Open in {Provider}" on the runs list, an icon link "Open <ref> in {Provider}" on the run page). The ticket comes from a trigger comment by a member whose `fake-board` account is linked through the Profile
 * flow. The local fake pod opens no change request (packages/core/src/kube/fake-pod.mjs), so TC-42.2's Given ("a run
 * with a change request numbered like #N") is set on the run row through the stack's Postgres, as run-model.spec.ts does
 * for `runs.model`; the case itself reads the run page.
 */

test.describe.configure({ timeout: 300_000 });

const TAG = randomBytes(3).toString('hex');
const TRIGGER = '/tr-run';
const RUNNER = { cpuMillicores: 500, memoryMiB: 1024 };
const BOARD_PATH = 'dev/demo';
const DATABASE_URL =
  process.env['AGENTDESK_E2E_DATABASE_URL'] ?? 'postgres://postgres:postgres@localhost:54329/agentdesk';

interface World {
  pa: APIRequestContext;
  slug: string;
  projectId: string;
  owner: Page;
  mem: Page;
  memUserId: string;
  /** The `fake-board` commenter name of the member. */
  memBoardAuthor: string;
  memBoardAuthorId: string;
}

let world: World;
const contexts: BrowserContext[] = [];
const started: string[] = [];

const accountNo = (): number => randomInt(100_000, 999_999);

test.beforeAll(async ({ browser, request }) => {
  test.setTimeout(600_000);
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);

  const pa = await asPlatformAdmin();
  try {
    const slug = `tr-${TAG}`;
    const org = await createOrg(pa, `Ticket refs ${TAG}`, slug);
    await seedOrgLimits(pa, org.id, AMPLE_LIMITS);
    const person = async (role: 'owner' | 'member', name: string): Promise<{ page: Page; userId: string }> => {
      const ctx = await browser.newContext();
      contexts.push(ctx);
      const page = await ctx.newPage();
      const { userId } = await inviteAndSignIn(page, pa, org.id, `tr-${name}-${TAG}`, role, { type: 'org' });
      return { page, userId };
    };
    const owner = await person('owner', 'owner');
    // Given: a project whose code is on `fake` and whose board is on `fake-board`.
    const { projectId, board } = await createProjectWith(owner.page, {
      connect: { method: 'app', account: accountNo() },
      repo: REPO_P1,
      board: { path: BOARD_PATH, fields: { email: `tr-${TAG}@board.test` } },
      triggerMode: 'webhook',
      codeTriggerMode: 'webhook',
    });
    const api = owner.page.request;
    await setRunnerSize(api, projectId, RUNNER);
    await seedProjectLimits(api, org.id, projectId, AMPLE_LIMITS);
    const agent = AgentDto.parse(await ok(await api.get(`/api/projects/${projectId}/agent`), 200, 'agent'));
    await ok(
      await api.put(`/api/agents/${agent.id}/credential`, {
        data: { type: 'api_key', value: `sk-ant-e2e-${randomBytes(8).toString('hex')}` },
      }),
      200,
      'set credential',
    );
    RuleDto.parse(
      await ok(
        await api.post(`/api/projects/${projectId}/rules`, {
          data: {
            trigger: { type: 'command', command: TRIGGER.slice(1), labelFilter: [], target: 'any' },
            enabled: true,
            kind: 'prompt',
            prompt: 'Reply with one short sentence.',
          },
        }),
        201,
        'create rule',
      ),
    );
    const mem = await person('member', 'mem');
    const boardUser = newProviderUser();
    await mapProviderUser(owner.page.request, {
      projectId,
      connectionId: board.id,
      providerUserId: boardUser.providerUserId,
      login: boardUser.providerLogin,
      userId: mem.userId,
    });
    world = {
      pa,
      slug,
      projectId,
      owner: owner.page,
      mem: mem.page,
      memUserId: mem.userId,
      memBoardAuthor: boardUser.providerLogin,
      memBoardAuthorId: boardUser.providerUserId,
    };
  } catch (error) {
    await Promise.all(contexts.map((c) => c.close().catch(() => null)));
    await pa.dispose();
    throw error;
  }
});

test.afterAll(async () => {
  for (const runId of started) await world.owner.request.post(`/api/runs/${runId}/cancel`).catch(() => null);
  await Promise.all(contexts.map((c) => c.close().catch(() => null)));
  await world.pa.dispose().catch(() => null);
});

/** A new `fake-board` ticket (id `FB-<n>`) and a trigger comment on it by the linked member: the run it starts. */
async function startBoardRun(): Promise<{ run: RunDto; ticketRef: string }> {
  const ticketRef = await addFakeBoardTicket(world.owner, BOARD_PATH);
  const res = await commentOnFakeBoard(world.owner, {
    projectId: world.projectId,
    ticketRef,
    body: TRIGGER,
    author: world.memBoardAuthor,
    authorId: world.memBoardAuthorId,
    deliver: 'webhook',
  });
  expect(res.runId, `comment outcome ${res.outcome}`).toBeTruthy();
  const runId = res.runId ?? '';
  started.push(runId);
  return { run: await runOf(world.mem, runId), ticketRef };
}

/** Sets the change request the run "opened" (the fake pod opens none), through the stack's Postgres. */
async function setChangeRequest(runId: string, ref: string): Promise<void> {
  const id = z.uuid().parse(runId);
  const url = `https://fake.invalid/${REPO_P1}/pull/${ref.replace(/^#/, '')}`;
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    const result = await client.query(
      `INSERT INTO run_change_requests (org_id, project_id, run_id, url, ref, source)
       SELECT org_id, project_id, id, $3, $2, 'broker' FROM runs WHERE id = $1`,
      [id, ref, url],
    );
    expect(result.rowCount, 'the change request row was stored').toBe(1);
  } finally {
    await client.end();
  }
}

test.describe('BR-42: ids as the provider gives them', () => {
  test('TC-42.1: a run started from a fake-board ticket shows the id exactly as FB-<n> with Open in {Provider} on the runs list and an icon link on the run page', async () => {
    const { run, ticketRef } = await startBoardRun();
    expect(ticketRef, 'the id as the board gives it').toMatch(/^FB-\d+$/);
    const boardName = await providerNameOf(world.mem, 'fake-board');
    const projectUrl = `/o/${world.slug}/p/${world.projectId}/runs`;

    await world.mem.goto(projectUrl);
    await expect(world.mem.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
    await expect(world.mem.getByText(ticketRef, { exact: true }).first()).toBeVisible({ timeout: 30_000 });
    await expect(world.mem.getByRole('link', { name: `Open in ${boardName}`, exact: true }).first()).toBeVisible();

    await world.mem.goto(`${projectUrl}/${run.number}`);
    const header = runHeader(world.mem);
    await expect(header.getByText(ticketRef, { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(header.getByRole('link', { name: `Open ${ticketRef} in ${boardName}`, exact: true })).toBeVisible();
  });

  test('TC-42.2: a run with a change request numbered #N shows it as given with its icon link to {Provider}', async () => {
    const { run } = await startBoardRun();
    const cr = `#${randomInt(100_000, 999_999)}`;
    await setChangeRequest(run.id, cr);
    const codeName = await providerNameOf(world.mem, 'fake');

    await world.mem.goto(`/o/${world.slug}/p/${world.projectId}/runs/${run.number}`);
    const header = runHeader(world.mem);
    await expect(header.getByText(cr, { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(header.getByRole('link', { name: `Open ${cr} in ${codeName}`, exact: true })).toBeVisible();
  });
});
