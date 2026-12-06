import { randomBytes, randomInt } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test';
import pg from 'pg';
import { z } from 'zod';
import { AgentDto, LinkedAccountsDto, RuleDto, type RunDto } from '@agentdesk/contracts';
import {
  AMPLE_LIMITS,
  API,
  addFakeBoardTicket,
  asPlatformAdmin,
  commentOnFakeBoard,
  connectFake,
  connectFakeBoard,
  createOrg,
  createProjectWith,
  inviteAndSignIn,
  linkFakeAccount,
  ok,
  providerNameOf,
  runHeader,
  runOf,
  seedOrgLimits,
  seedProjectLimits,
  setRunnerSize,
  unlinkFakeAccount,
} from './helpers';
import { REPO_P1 } from './rbac-cast';

/*
 * Local end-to-end for a mixed project, one whose code is on `fake` and whose board is on `fake-board` (spec "E2E
 * requirements": BR-12 mixed, BR-17, BR-34, BR-35, BR-36). A comment starts a run only when its author's provider
 * account is linked to a user who holds run:create on the project. A dev login links a `fake` account (the handle) for
 * every user; the `fake-board` account is linked through the Profile flow (account `n` comments as
 * `fake-board-acct-n`, and the numbers are global, so each is drawn at random). Comments come in through the dev fake
 * endpoints with an explicit author.
 *
 * Not proved here: that the agent opens a change request and posts its result comment (TC-12.1, TC-34.1). The local
 * fake pod (packages/core/src/kube/fake-pod.mjs) runs the agent but opens no change request and posts no result
 * comment, so those cases assert the run (project, owner, side, provider) and the "started" comment on the ticket the
 * run came from. The lower tests that prove the rest are in apps/worker/test/run.activities.int.test.ts. TC-17.1's Given
 * ("its change request opened") is set on the run row through the stack's Postgres, as run-model.spec.ts does for
 * `runs.model`; the case itself reads the run page.
 */

test.describe.configure({ timeout: 300_000 });

// Playwright runs the serial BR-36 group and the rest as two groups of one worker, each with its own
// `beforeAll`: the tag is renewed in every setup so the org slug and handles never collide.
let TAG = randomBytes(3).toString('hex');
const TRIGGER = '/mx-run';
const RUNNER = { cpuMillicores: 500, memoryMiB: 1024 };
const BOARD_PATH = 'dev/demo';
const DATABASE_URL =
  process.env['AGENTDESK_E2E_DATABASE_URL'] ?? 'postgres://postgres:postgres@localhost:54329/agentdesk';

interface Person {
  handle: string;
  userId: string;
  page: Page;
}

interface World {
  browser: Browser;
  pa: APIRequestContext;
  orgId: string;
  slug: string;
  projectId: string;
  owner: Person;
  /** A member with run:create linked at both providers. */
  mem: Person;
  /** The `fake-board` commenter name of `mem`. */
  memBoardAuthor: string;
}

let world: World;
const contexts: BrowserContext[] = [];
const started: string[] = [];

const accountNo = (): number => randomInt(100_000, 999_999);

/** A person with `role` on the whole org, signed in on a page of their own. */
async function join(
  browser: Browser,
  pa: APIRequestContext,
  orgId: string,
  role: 'owner' | 'member',
  name: string,
): Promise<Person> {
  const ctx = await browser.newContext();
  contexts.push(ctx);
  const page = await ctx.newPage();
  const handle = `mx-${name}-${TAG}`;
  const { userId } = await inviteAndSignIn(page, pa, orgId, handle, role, { type: 'org' });
  return { handle, userId, page };
}

test.beforeAll(async ({ browser, request }) => {
  test.setTimeout(600_000);
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);

  TAG = randomBytes(3).toString('hex');
  const pa = await asPlatformAdmin();
  try {
    const slug = `mx-${TAG}`;
    const org = await createOrg(pa, `Mixed ${TAG}`, slug);
    await seedOrgLimits(pa, org.id, AMPLE_LIMITS);
    const owner = await join(browser, pa, org.id, 'owner', 'owner');
    // Given: a project whose code is on `fake` and whose board is on `fake-board`.
    const code = await connectFake(owner.page, 'app', accountNo());
    const board = await connectFakeBoard(owner.page, { email: `mx-${TAG}@board.test` });
    const { projectId } = await createProjectWith(owner.page, {
      code,
      repo: REPO_P1,
      board,
      boardPath: BOARD_PATH,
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
            command: TRIGGER.slice(1),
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
    const mem = await join(browser, pa, org.id, 'member', 'mem');
    const n = accountNo();
    await linkFakeAccount(mem.page, 'fake-board', n);
    world = { browser, pa, orgId: org.id, slug, projectId, owner, mem, memBoardAuthor: `fake-board-acct-${n}` };
  } catch (error) {
    await Promise.all(contexts.map((c) => c.close().catch(() => null)));
    await pa.dispose();
    throw error;
  }
});

test.afterAll(async () => {
  for (const runId of started) await world.owner.page.request.post(`/api/runs/${runId}/cancel`).catch(() => null);
  await Promise.all(contexts.map((c) => c.close().catch(() => null)));
  await world.pa.dispose().catch(() => null);
});

const PostedList = z.array(z.object({ ticketRef: z.string(), body: z.string() }));

/** What the desk posted on a ticket (`GET /dev/fake/posted`). */
async function postedOn(repoPath: string, ticketRef: string): Promise<string[]> {
  const res = await world.owner.page.request.get(
    `/dev/fake/posted?repoPath=${encodeURIComponent(repoPath)}&ticketRef=${encodeURIComponent(ticketRef)}`,
  );
  return PostedList.parse(await ok(res, 200, 'posted comments')).map((c) => c.body);
}

const STARTED = /^Agent Desk started run #\d+ /;

/** A new ticket on the project's board and a trigger comment on it by the linked member: the run it starts. */
async function startBoardRun(): Promise<{ run: RunDto; ticketRef: string }> {
  const { owner, mem, projectId } = world;
  const ticketRef = await addFakeBoardTicket(owner.page, BOARD_PATH);
  const res = await commentOnFakeBoard(owner.page, {
    projectId,
    ticketRef,
    body: TRIGGER,
    author: world.memBoardAuthor,
    deliver: 'webhook',
  });
  expect(res.runId, `comment outcome ${res.outcome}`).toBeTruthy();
  const runId = res.runId ?? '';
  started.push(runId);
  const run = await runOf(mem.page, runId);
  return { run, ticketRef };
}

/** Sets the change request the run "opened" (the fake pod opens none), through the stack's Postgres. */
async function setChangeRequest(runId: string, ref: string): Promise<void> {
  const id = z.uuid().parse(runId);
  const url = `https://fake.invalid/${REPO_P1}/pull/${ref.replace(/^#/, '')}`;
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    const result = await client.query(
      'UPDATE runs SET change_request_ref = $2, change_request_url = $3 WHERE id = $1',
      [id, ref, url],
    );
    expect(result.rowCount, 'the run row was updated').toBe(1);
  } finally {
    await client.end();
  }
}

const runUrl = (run: RunDto): string => `/o/${world.slug}/p/${world.projectId}/runs/${run.number}`;

test.describe('BR-12: a command comment on a board of another provider starts a run', () => {
  test('TC-12.1: a linked member with run:create comments on a fake-board ticket of a mixed project, a run starts in the project and the ticket gets the desk comment', async () => {
    const { run, ticketRef } = await startBoardRun();
    expect(run.projectId, 'the run is in the project').toBe(world.projectId);
    expect(run.ownerUserId, 'the run is owned by the member').toBe(world.mem.userId);
    expect(run.ticketProvider, 'the ticket is on the board provider').toBe('fake-board');
    expect(run.ticket.ref, 'the ticket ref as the board gives it').toBe(ticketRef);
    await expect
      .poll(async () => (await postedOn(BOARD_PATH, ticketRef)).some((t) => STARTED.test(t)), { timeout: 60_000 })
      .toBe(true);
  });
});

test.describe('BR-17: the run page links both refs', () => {
  test('TC-17.1: a run of a mixed project with its change request opened shows both refs, one Open in action each', async () => {
    const { run, ticketRef } = await startBoardRun();
    const cr = `#${randomInt(100_000, 999_999)}`;
    await setChangeRequest(run.id, cr);
    const boardName = await providerNameOf(world.mem.page, 'fake-board');
    const codeName = await providerNameOf(world.mem.page, 'fake');

    await world.mem.page.goto(runUrl(run));
    const header = runHeader(world.mem.page);
    await expect(header.getByText(ticketRef, { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(header.getByText(cr, { exact: true })).toBeVisible();
    await expect(header.getByRole('link', { name: `Open in ${boardName}`, exact: true })).toHaveCount(1);
    await expect(header.getByRole('link', { name: `Open in ${codeName}`, exact: true })).toHaveCount(1);
    await expect(header.getByRole('link', { name: /^Open in / })).toHaveCount(2);
  });

  test('TC-17.2: a run whose change request is not yet opened shows only the ticket ref and its Open in action', async () => {
    const { run, ticketRef } = await startBoardRun();
    const boardName = await providerNameOf(world.mem.page, 'fake-board');

    await world.mem.page.goto(runUrl(run));
    const header = runHeader(world.mem.page);
    await expect(header.getByText(ticketRef, { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(header.getByRole('link', { name: `Open in ${boardName}`, exact: true })).toHaveCount(1);
    await expect(header.getByRole('link', { name: /^Open in / })).toHaveCount(1);
  });
});

test.describe('BR-34: a comment on a change request starts a run', () => {
  test('TC-34.1: a linked member comments a command on a change request of the fake repo, a run starts and the change request gets the desk comment', async () => {
    const { owner, mem, projectId } = world;
    const number = randomInt(100_000, 1_000_000_000);
    await ok(
      await owner.page.request.post('/dev/fake/tickets', {
        data: { repoPath: REPO_P1, number, kind: 'pr', title: `mx change request ${TAG}` },
      }),
      201,
      'fake change request',
    );
    const res = z.object({ outcome: z.string(), runId: z.string().optional() }).parse(
      await ok(
        await owner.page.request.post('/dev/fake/comments', {
          data: {
            repoPath: REPO_P1,
            ticketNumber: number,
            body: TRIGGER,
            deliver: 'webhook',
            projectId,
            author: mem.handle,
          },
        }),
        201,
        'fake comment',
      ),
    );
    expect(res.runId, `comment outcome ${res.outcome}`).toBeTruthy();
    const runId = res.runId ?? '';
    started.push(runId);
    const run = await runOf(mem.page, runId);
    expect(run.projectId, 'the run is in the project').toBe(projectId);
    expect(run.ownerUserId, 'the run is owned by the member').toBe(mem.userId);
    expect(run.ticketSide, 'the run came from the code side').toBe('code');
    expect(run.ticketProvider, 'the run came from the code provider').toBe('fake');
    await expect
      .poll(async () => (await postedOn(REPO_P1, String(number))).some((t) => STARTED.test(t)), { timeout: 60_000 })
      .toBe(true);
  });
});

test.describe('BR-35: a code-host issue comment in a mixed project starts nothing', () => {
  test('TC-35.1: a linked member with run:create comments a command on an issue of the fake repo, no run starts and nothing is posted', async () => {
    const { owner, mem, projectId } = world;
    const number = randomInt(100_000, 1_000_000_000);
    await ok(
      await owner.page.request.post('/dev/fake/tickets', {
        data: { repoPath: REPO_P1, number, kind: 'issue', title: `mx code-host issue ${TAG}` },
      }),
      201,
      'fake issue',
    );
    const runsBefore = (await listRunIds()).length;
    const res = z.object({ outcome: z.string(), runId: z.string().optional() }).parse(
      await ok(
        await owner.page.request.post('/dev/fake/comments', {
          data: {
            repoPath: REPO_P1,
            ticketNumber: number,
            body: TRIGGER,
            deliver: 'webhook',
            projectId,
            author: mem.handle,
          },
        }),
        201,
        'fake comment',
      ),
    );
    expect(res.outcome, 'the intake outcome').toBe('ignored_target');
    expect(res.runId, 'no run id').toBeUndefined();
    expect((await listRunIds()).length, 'no run started').toBe(runsBefore);
    expect(await postedOn(REPO_P1, String(number)), 'nothing is posted').toEqual([]);
  });
});

async function listRunIds(): Promise<string[]> {
  const body = z
    .object({ items: z.array(z.object({ id: z.string() })) })
    .parse(
      await ok(
        await world.owner.page.request.get(`/api/projects/${world.projectId}/runs?filter=all&pageSize=100`),
        200,
        'run list',
      ),
    );
  return body.items.map((r) => r.id);
}

test.describe('BR-36: the notice names every unlinked provider', () => {
  // The second case continues the first with the same person: serial.
  test.describe.configure({ mode: 'serial' });

  let who: Person | undefined;
  const banner = (page: Page, providerName: string) =>
    page.getByText(`Link your ${providerName} account`, { exact: true });

  test('TC-36.1: a member with run:create linked at neither provider sees the notice name both', async () => {
    const person = await join(world.browser, world.pa, world.orgId, 'member', 'half');
    who = person;
    // A dev login linked a `fake` account: remove it so neither provider is linked.
    const groups = LinkedAccountsDto.parse(
      await ok(await person.page.request.get('/api/me/linked-accounts'), 200, 'linked accounts'),
    );
    for (const a of groups.find((g) => g.provider === 'fake')?.accounts ?? []) {
      await unlinkFakeAccount(person.page, a.id);
    }
    const boardName = await providerNameOf(person.page, 'fake-board');
    const codeName = await providerNameOf(person.page, 'fake');

    await person.page.goto(`/o/${world.slug}/p/${world.projectId}/runs`);
    await expect(person.page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
    await expect(banner(person.page, boardName)).toBeVisible();
    await expect(banner(person.page, codeName)).toBeVisible();
  });

  test('TC-36.2: the same member with fake-board linked only sees the notice name only fake', async () => {
    if (!who) throw new Error('TC-36.1 did not run first');
    const boardName = await providerNameOf(who.page, 'fake-board');
    const codeName = await providerNameOf(who.page, 'fake');
    await linkFakeAccount(who.page, 'fake-board', accountNo());

    await who.page.goto(`/o/${world.slug}/p/${world.projectId}/runs`);
    await expect(who.page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
    await expect(banner(who.page, codeName)).toBeVisible();
    await expect(banner(who.page, boardName)).toHaveCount(0);
  });
});
