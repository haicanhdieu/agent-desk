import { createHash, randomBytes, randomInt } from 'node:crypto';
import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';
import pg from 'pg';
import { z } from 'zod';
import { AgentDto, AuditEntryDto, ConnectionDto, ProjectDto, RuleDto, pageOf, type RunDto } from '@agentdesk/contracts';
import {
  AMPLE_LIMITS,
  API,
  FAKE_BOARD_SITE,
  addFakeBoardTicket,
  asPlatformAdmin,
  listConnections,
  createOrg,
  createManagedWebhook,
  createProjectWith,
  deleteFakeManagedHook,
  fakeBoardExternalId,
  inviteAndSignIn,
  mapProviderUser,
  newProviderUser,
  ok,
  openSidePane,
  paneInterval,
  saveSidePane,
  sideBlock,
  openAgent,
  podLogLines,
  postFakeComment,
  providerNameOf,
  revokeConnection,
  runHeader,
  runOf,
  readWebhookConfiguration,
  seedOrgLimits,
  seedProjectLimits,
  setProjectSides,
  setRunnerSize,
  sidePane,
  waitForSideRegistration,
  type BoardSide,
} from './helpers';
import { REPO_P1, REPO_P2 } from './rbac-cast';
import { closeSelect, openSelect, pickOption } from '../select';

/*
 * Local end-to-end for a mixed project, one whose code is on `fake` and whose board is on `fake-board` (ADR-0106:
 * BR-19 TC-19.1 and TC-19.2, plus the mixed-project cases kept from the multi-provider
 * set: BR-12 mixed, BR-17, BR-34, and BR-3 and BR-6 of the repository and board redesign). A comment starts a run only when its author's provider user id is mapped, on
 * the connection the event came from, to a user who holds run:create on the project. The board and the code host are two
 * connections, so a person is mapped on each separately (an admin maps; the owner does it here). Comments come in
 * through the dev fake endpoints with an explicit author login and provider user id. The Profile "link your account"
 * notice (old BR-36) no longer exists (BR-23): its absence is a mock case.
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
/** The key typed into the board connection; the fake board hands it to the run pod (ADR 0107). */
const boardKey = (): string => `fake-secret-mxkey${TAG}`;
const DATABASE_URL =
  process.env['AGENTDESK_E2E_DATABASE_URL'] ?? 'postgres://postgres:postgres@localhost:54329/agentdesk';

interface Person {
  handle: string;
  userId: string;
  page: Page;
}

/** A provider user on the fake provider: the login a comment shows and the id the mapping is keyed by. */
interface Commenter {
  login: string;
  id: string;
}

interface World {
  browser: Browser;
  pa: APIRequestContext;
  orgId: string;
  slug: string;
  projectId: string;
  owner: Person;
  /** The project's code connection (`fake`) and board connection (`fake-board`). */
  codeId: string;
  boardId: string;
  /** A member with run:create mapped on both connections. */
  mem: Person;
  /** `mem`'s provider users on the board connection and on the code connection. */
  memBoard: Commenter;
  memCode: Commenter;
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

/** Maps `who` to a new provider user on the connection (the owner is the admin who does it); returns that user. */
async function mapPerson(admin: Person, projectId: string, connectionId: string, who: Person): Promise<Commenter> {
  const { providerUserId, providerLogin } = newProviderUser();
  await mapProviderUser(admin.page.request, {
    projectId,
    connectionId,
    providerUserId,
    login: providerLogin,
    userId: who.userId,
  });
  return { login: providerLogin, id: providerUserId };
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
    // Webhook deliveries need both sides saved Webhook explicitly: a side left out is Polling.
    const { projectId, code, board } = await createProjectWith(owner.page, {
      connect: { method: 'app', account: accountNo() },
      repo: REPO_P1,
      board: { path: BOARD_PATH, fields: { email: `mx-${TAG}@board.test`, apiKey: boardKey() } },
      triggerMode: 'webhook',
      codeTriggerMode: 'webhook',
    });
    // The code side is an app install: its webhook is the app's own, so it records no hook of its own to wait for.
    await waitForSideRegistration(owner.page, projectId, 'board', 'registered');
    await makeRunnable(owner.page, org.id, projectId);
    const mem = await join(browser, pa, org.id, 'member', 'mem');
    const memBoard = await mapPerson(owner, projectId, board.id, mem);
    const memCode = await mapPerson(owner, projectId, code.id, mem);
    world = {
      browser,
      pa,
      orgId: org.id,
      slug,
      projectId,
      owner,
      codeId: code.id,
      boardId: board.id,
      mem,
      memBoard,
      memCode,
    };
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

/** A new ticket on the project's board and a trigger comment on it by the mapped member: the run it starts. */
async function startBoardRun(as: Commenter = world.memBoard): Promise<{ run: RunDto; ticketRef: string }> {
  const { owner, mem, projectId } = world;
  const ticketRef = await addFakeBoardTicket(owner.page, BOARD_PATH);
  const res = await postFakeComment(owner.page.request, {
    side: 'board',
    repoPath: BOARD_PATH,
    ticketRef,
    body: TRIGGER,
    authorHandle: as.login,
    authorId: as.id,
    projectId,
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
      `INSERT INTO run_change_requests (org_id, project_id, run_id, url, ref, source)
       SELECT org_id, project_id, id, $3, $2, 'broker' FROM runs WHERE id = $1`,
      [id, ref, url],
    );
    expect(result.rowCount, 'the change request row was stored').toBe(1);
  } finally {
    await client.end();
  }
}

const runUrl = (run: RunDto): string => `/o/${world.slug}/p/${world.projectId}/runs/${run.number}`;

test.describe('BR-12: a command comment on a board of another provider starts a run', () => {
  test('TC-12.1: a mapped member with run:create comments on a fake-board ticket of a mixed project, a run starts in the project and the ticket gets the desk comment', async () => {
    const { run, ticketRef } = await startBoardRun();
    expect(run.projectId, 'the run is in the project').toBe(world.projectId);
    expect(run.ownerUserId, 'the run is owned by the member').toBe(world.mem.userId);
    expect(run.ticketProvider, 'the ticket is on the board provider').toBe('fake-board');
    expect(run.ticket?.ref, 'the ticket ref as the board gives it').toBe(ticketRef);
    await expect
      .poll(async () => (await postedOn(BOARD_PATH, ticketRef)).some((t) => STARTED.test(t)), { timeout: 60_000 })
      .toBe(true);
  });
});

test.describe('BR-12 (#532), BR-1: the run pod reads the board with a placeholder, never the board connection key', () => {
  test('a run started from the board has a placeholder for the board key in its pod, and the key is never logged', async () => {
    const { run } = await startBoardRun();
    const real = createHash('sha256').update(boardKey()).digest('hex').slice(0, 12);
    const seen: { lines: string[] } = { lines: [] };
    await expect
      .poll(
        async () => {
          seen.lines = await podLogLines(run.id);
          return seen.lines.some((l) => l.startsWith('agentdesk: env FAKE_BOARD_TOKEN '));
        },
        { timeout: 60_000 },
      )
      .toBe(true);
    const line = seen.lines.find((l) => l.startsWith('agentdesk: env FAKE_BOARD_TOKEN ')) ?? '';
    expect(line, 'a hash line of 12 hex digits').toMatch(/^agentdesk: env FAKE_BOARD_TOKEN [0-9a-f]{12}$/);
    expect(line, 'the hash is not that of the real board key').not.toBe(`agentdesk: env FAKE_BOARD_TOKEN ${real}`);
    expect(seen.lines.join('\n')).not.toContain(boardKey());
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
    await expect(header.getByRole('link', { name: `Open ${ticketRef} in ${boardName}`, exact: true })).toHaveCount(1);
    await expect(header.getByRole('link', { name: `Open ${cr} in ${codeName}`, exact: true })).toHaveCount(1);
    await expect(header.getByRole('link', { name: /^Open .+ in / })).toHaveCount(2);
  });

  test('TC-17.2: a run whose change request is not yet opened shows only the ticket ref and its Open in action', async () => {
    const { run, ticketRef } = await startBoardRun();
    const boardName = await providerNameOf(world.mem.page, 'fake-board');

    await world.mem.page.goto(runUrl(run));
    const header = runHeader(world.mem.page);
    await expect(header.getByText(ticketRef, { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(header.getByRole('link', { name: `Open ${ticketRef} in ${boardName}`, exact: true })).toHaveCount(1);
    await expect(header.getByRole('link', { name: /^Open .+ in / })).toHaveCount(1);
  });
});

test.describe('BR-34: a comment on a change request starts a run', () => {
  test('TC-34.1: a mapped member comments a command on a change request of the fake repo, a run starts and the change request gets the desk comment', async () => {
    const { owner, mem, memCode, projectId } = world;
    const number = randomInt(100_000, 1_000_000_000);
    await ok(
      await owner.page.request.post('/dev/fake/tickets', {
        data: { repoPath: REPO_P1, number, kind: 'pr', title: `mx change request ${TAG}` },
      }),
      201,
      'fake change request',
    );
    const res = await postFakeComment(owner.page.request, {
      side: 'code',
      repoPath: REPO_P1,
      ticketRef: String(number),
      body: TRIGGER,
      authorHandle: memCode.login,
      authorId: memCode.id,
      projectId,
    });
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

test.describe('BR-6: a command on a repository issue of a mixed project starts a run and gets its result there', () => {
  test('BR-3, BR-6 (TC-35.1 turned round): a mapped member comments a command on an issue of the fake repo, a run starts and its result is posted on the issue', async () => {
    const { owner, mem, memCode, projectId } = world;
    const number = randomInt(100_000, 1_000_000_000);
    await ok(
      await owner.page.request.post('/dev/fake/tickets', {
        data: { repoPath: REPO_P1, number, kind: 'issue', title: `mx code-host issue ${TAG}` },
      }),
      201,
      'fake issue',
    );
    const runsBefore = (await listRunIds()).length;
    const res = await postFakeComment(owner.page.request, {
      side: 'code',
      repoPath: REPO_P1,
      ticketRef: String(number),
      body: `${TRIGGER} --fake-exit-ok`,
      authorHandle: memCode.login,
      authorId: memCode.id,
      projectId,
    });
    expect(res.runId, `comment outcome ${res.outcome}`).toBeTruthy();
    const runId = res.runId ?? '';
    started.push(runId);
    expect((await listRunIds()).length, 'one run started').toBe(runsBefore + 1);
    const run = await runOf(mem.page, runId);
    expect(run.ownerUserId, 'the run is owned by the member').toBe(mem.userId);
    expect(run.ticketSide, 'the run belongs to the repository').toBe('code');
    for (const line of [STARTED, /^Agent Desk run #\d+ finished: \*\*succeeded\*\*/]) {
      await expect
        .poll(async () => (await postedOn(REPO_P1, String(number))).some((t) => line.test(t)), {
          message: `${line.source} is posted on the issue`,
          timeout: 120_000,
        })
        .toBe(true);
    }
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

/** Gives a project an agent with a credential, a runner size, ample limits and the `/mx-run` rule, so a comment can start a run. */
async function makeRunnable(page: Page, orgId: string, projectId: string): Promise<void> {
  const api = page.request;
  await setRunnerSize(api, projectId, RUNNER);
  await seedProjectLimits(api, orgId, projectId, AMPLE_LIMITS);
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
}

// ---- Trigger mode per side: a project whose repository and board are on different connections ----

type Mode = 'webhook' | 'polling';

interface Mixed {
  id: string;
  name: string;
  code: ConnectionDto;
  codeExternalId: string;
  board: ConnectionDto;
  boardExternalId: string;
  /** The board's managed webhook at the fake provider; null when the board is on Polling. */
  boardHookId: string | null;
  email: string;
  apiKey: string;
}

/** A project on its own two fresh connections (so its hooks are counted on their own) with each side saved as asked. */
async function mixedProject(opts: { board: Mode; code: Mode; runnable?: boolean }): Promise<Mixed> {
  const { owner } = world;
  const account = accountNo();
  const email = `mx-${TAG}-${randomBytes(3).toString('hex')}@board.test`;
  const apiKey = `fake-secret-${randomBytes(6).toString('hex')}`;
  const { projectId, code, board, boardHookId } = await createProjectWith(owner.page, {
    connect: { method: 'app', account },
    repo: REPO_P1,
    board: { path: BOARD_PATH, fields: { email, apiKey } },
    triggerMode: opts.board,
    codeTriggerMode: opts.code,
  });
  if (opts.board === 'webhook') await waitForSideRegistration(owner.page, projectId, 'board', 'registered');
  if (opts.code === 'webhook') await waitForSideRegistration(owner.page, projectId, 'code', 'registered');
  if (opts.runnable) await makeRunnable(owner.page, world.orgId, projectId);
  const project = ProjectDto.parse(
    await ok(await owner.page.request.get(`/api/projects/${projectId}`), 200, 'project'),
  );
  return {
    id: projectId,
    name: project.name,
    code,
    codeExternalId: `fake-${account}`,
    board,
    boardExternalId: fakeBoardExternalId(FAKE_BOARD_SITE, email),
    boardHookId,
    email,
    apiKey,
  };
}

/** The board's hook is gone at the provider while the board stays on Webhook (BR-13); the next open of its webhook settings finds it. */
async function failBoardHook(p: Mixed): Promise<void> {
  const { page } = world.owner;
  if (p.boardHookId) await deleteFakeManagedHook(page, p.boardExternalId, p.boardHookId);
  await readWebhookConfiguration(page, p.id, p.board);
  await waitForSideRegistration(page, p.id, 'board', 'skipped');
}

async function waitForNeedsReconnect(projectId: string, connectionId: string): Promise<void> {
  const { page } = world.owner;
  await expect
    .poll(
      async () => {
        const all = await listConnections(page, projectId);
        return all.find((c) => c.id === connectionId)?.health;
      },
      { timeout: 30_000, intervals: [500, 1000, 2000] },
    )
    .toBe('needs_reconnect');
}

async function openDesk(p: Mixed): Promise<Page> {
  await openAgent(world.owner.page, world.slug, p.id, 'github');
  return world.owner.page;
}

const checkNow = (page: Page, side: BoardSide): Locator =>
  sideBlock(page, side).getByRole('button', { name: 'Check now', exact: true });

/** Sets how often a side polls in its Edit pane, saves, and waits for the answer. */
async function saveInterval(page: Page, side: BoardSide, interval: string): Promise<number> {
  await openSidePane(page, side);
  await paneInterval(page, side).selectOption(interval);
  return (await saveSidePane(page, side)).status();
}

async function runsOf(projectId: string): Promise<string[]> {
  const body = z
    .object({ items: z.array(z.object({ id: z.string() })) })
    .parse(
      await ok(
        await world.owner.page.request.get(`/api/projects/${projectId}/runs?filter=all&pageSize=100`),
        200,
        'run list',
      ),
    );
  started.push(...body.items.map((r) => r.id));
  return body.items.map((r) => r.id);
}

async function auditIds(projectId: string): Promise<AuditEntryDto[]> {
  return pageOf(AuditEntryDto).parse(
    await ok(await world.owner.page.request.get(`/api/projects/${projectId}/audit?pageSize=100`), 200, 'project audit'),
  ).items;
}

test.describe('BR-2: a row per side for a mixed project', () => {
  test('TC-2.1: a project on two connections offers a Trigger mode and a Check every for Repository and for Board', async () => {
    const p = await mixedProject({ board: 'polling', code: 'polling' });
    const page = await openDesk(p);

    for (const side of ['Repository', 'Board'] as const) {
      const pane = await openSidePane(page, side);
      await expect(
        (await openSelect(sidePane(page, side), 'Trigger mode')).getByRole('radio', { name: 'Polling', exact: true }),
      ).toBeVisible();
      await closeSelect(sidePane(page, side), 'Trigger mode');
      await expect(paneInterval(page, side)).toHaveCount(1);
      await pane.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(pane).toHaveCount(0);
    }
  });

  test('TC-2.2: changing the Repository Check every to 30 min keeps the Board interval, also after a reload', async () => {
    const p = await mixedProject({ board: 'polling', code: 'polling' });
    const page = await openDesk(p);

    expect(await saveInterval(page, 'Repository', '30 min'), 'the interval save is accepted').toBe(200);

    await page.reload();
    await expect(sideBlock(page, 'Repository').getByText('Polling every 30 min', { exact: true })).toBeVisible();
    await expect(sideBlock(page, 'Board').getByText('Polling every 10 min', { exact: true })).toBeVisible();
  });
});

test.describe('BR-10: the warning of a saved Webhook side without a hook, per side', () => {
  test('TC-10.3: the warning shows only in the Board section when the repository is on Polling', async () => {
    const p = await mixedProject({ board: 'webhook', code: 'polling' });
    await failBoardHook(p);
    const page = await openDesk(p);
    const boardName = await providerNameOf(page, 'fake-board');

    await expect(sideBlock(page, 'Board')).toContainText(`Webhook is not set up for ${boardName} yet.`);
    await expect(sideBlock(page, 'Repository')).not.toContainText('Webhook is not set up');
  });
});

test.describe('BR-17: a Webhook side is never polled', () => {
  test('TC-17.2 (per side): a board comment without a webhook starts no run on Check now, and only the Repository shows Last checked', async () => {
    const p = await mixedProject({ board: 'webhook', code: 'polling', runnable: true });
    const { owner } = world;
    const ticketRef = await addFakeBoardTicket(owner.page, BOARD_PATH);
    // Mapped on this project's own board connection, so the only reason no run starts is that the side is not polled.
    const commenter = await mapPerson(owner, p.id, p.board.id, world.mem);
    const posted = await postFakeComment(owner.page.request, {
      side: 'board',
      repoPath: BOARD_PATH,
      ticketRef,
      body: TRIGGER,
      authorHandle: commenter.login,
      authorId: commenter.id,
      projectId: p.id,
      deliver: 'poll',
    });
    expect(posted.outcome, 'the comment is stored for a poll').toBe('queued_for_poll');
    const page = await openDesk(p);

    await expect(checkNow(page, 'Board')).toHaveCount(0);
    await checkNow(page, 'Repository').click();
    await expect(sideBlock(page, 'Repository').getByText(/Last checked /)).toBeVisible({
      timeout: 60_000,
    });
    await expect(sideBlock(page, 'Board').getByText(/Last checked /)).toHaveCount(0);
    expect(await runsOf(p.id), 'the poll did not read the Webhook side').toEqual([]);
  });
});

test.describe('BR-19: the health of a mixed project, per side', () => {
  test('TC-19.1: a failed board hook shows in the Board section and the Repository section stays healthy', async () => {
    const p = await mixedProject({ board: 'webhook', code: 'polling' });
    await failBoardHook(p);
    const page = await openDesk(p);
    const boardName = await providerNameOf(page, 'fake-board');

    await checkNow(page, 'Repository').click();
    const repository = sideBlock(page, 'Repository');
    await expect(repository.getByText(/Last checked /)).toBeVisible({ timeout: 60_000 });
    // The poll found nothing to act on: no comment was posted, so it started no run.
    expect(await runsOf(p.id), 'no new comments, so no run').toEqual([]);
    await expect(repository.getByText(/Webhook is not set up|Needs reconnect|The last check failed/)).toHaveCount(0);
    await expect(sideBlock(page, 'Board')).toContainText(`Webhook is not set up for ${boardName} yet.`);
  });

  test('TC-19.2: a revoked repository connection shows in the Repository section and the Board shows its Webhook activity', async () => {
    const p = await mixedProject({ board: 'webhook', code: 'polling' });
    await revokeConnection(world.owner.page, p.codeExternalId);
    // The Polling side learns of the revoke when it next polls: Check now is that poll (its answer is not the case here).
    await world.owner.page.request.post(`/api/projects/${p.id}/connection/poll`);
    await waitForNeedsReconnect(p.id, p.code.id);
    const page = await openDesk(p);

    await expect(sideBlock(page, 'Repository')).toContainText('Needs reconnect');
    const board = sideBlock(page, 'Board');
    await expect(board.getByText('No comment yet. Write one to test it.')).toBeVisible();
    await expect(board).not.toContainText('Needs reconnect');
    await expect(board).not.toContainText('Webhook is not set up');
  });

  test('TC-19.3: the Projects list names the failing side and the provider', async () => {
    const p = await mixedProject({ board: 'webhook', code: 'polling' });
    await failBoardHook(p);
    const page = world.owner.page;
    const boardName = await providerNameOf(page, 'fake-board');

    await page.goto(`/o/${world.slug}/projects`);
    // The projects of this org share one name: the row is found by its link.
    const row = page.getByRole('row').filter({ has: page.locator(`a[href$="/p/${p.id}/runs"]`) });
    await expect(row).toContainText(new RegExp(`Board: no webhook on ${boardName}`, 'i'));
  });
});

test.describe('BR-20: Check now polls only the Polling sides', () => {
  test('TC-20.1: the one Check now, on the Repository, updates only the Repository Last checked', async () => {
    const p = await mixedProject({ board: 'webhook', code: 'polling' });
    const page = await openDesk(p);

    await expect(page.getByRole('button', { name: 'Check now', exact: true })).toHaveCount(1);
    await checkNow(page, 'Repository').click();
    await expect(sideBlock(page, 'Repository').getByText(/Last checked /)).toBeVisible({
      timeout: 60_000,
    });
    await expect(sideBlock(page, 'Board').getByText(/Last checked /)).toHaveCount(0);
  });
});

test.describe('BR-21: the audit log names the side, the old and the new value', () => {
  test('TC-21.1: changing the Repository interval from 10 to 30 min is one entry for the repository side only', async () => {
    const p = await mixedProject({ board: 'polling', code: 'polling' });
    const before = new Set((await auditIds(p.id)).map((e) => e.id));
    const page = await openDesk(p);

    expect(await saveInterval(page, 'Repository', '30 min'), 'the interval save is accepted').toBe(200);

    const changes = (await auditIds(p.id)).filter((e) => !before.has(e.id)).flatMap((e) => e.changes);
    expect(changes).toContainEqual({ field: 'codePollIntervalSeconds', from: '600', to: '1800' });
    expect(
      changes.filter((c) => c.field === 'pollIntervalSeconds' || c.field === 'triggerMode'),
      'no entry for the board side',
    ).toEqual([]);
  });
});

/** The git identity line the run's pod logged, once it appears (the fake pod logs it at start). */
async function identityOf(runId: string): Promise<string> {
  const prefix = 'agentdesk: git identity ';
  const seen: { line?: string } = {};
  await expect
    .poll(
      async () => {
        const line = (await podLogLines(runId)).find((l) => l.startsWith(prefix));
        if (line !== undefined) seen.line = line;
        return line !== undefined;
      },
      { timeout: 60_000 },
    )
    .toBe(true);
  return (seen.line ?? '').slice(prefix.length);
}

test.describe('BR-19: the run owner authors the commits, from the code connection', () => {
  test('TC-19.1: a run started from the board by a member mapped on the code connection is committed as their mapped code identity', async () => {
    const { run } = await startBoardRun();
    const { login } = world.memCode;
    expect(await identityOf(run.id)).toBe(`${login} ${login}@users.noreply.fake.invalid`);
  });

  test('TC-19.2: a run started from the board by a member with no mapping on the code connection is committed as their Agent Desk name and email', async () => {
    const person = await join(world.browser, world.pa, world.orgId, 'member', 'boardonly');
    const onBoard = await mapPerson(world.owner, world.projectId, world.boardId, person);
    const { run } = await startBoardRun(onBoard);
    expect(run.ownerUserId, 'the run is owned by the board-only member').toBe(person.userId);
    // A dev login names the user by the handle and gives it `<handle>@dev.local`, both lower case.
    const name = person.handle.toLowerCase();
    expect(await identityOf(run.id)).toBe(`${name} ${name}@dev.local`);
  });
});

// TC-19.3 (neither a usable mapping nor a usable name and email: the bot) is not proved here: a dev login always gives
// the user a valid name and email, and `/auth/update-user` is not an allowed path, so the stack cannot make them unusable.
// The lowest layer that proves it is packages/core/test/run-author.test.ts (resolveRunAuthor).

/** A project on a `fake` connection of its own that serves both sides (repository and board are `dev/demo`). */
async function sharedProject(
  mode: Mode,
  account = accountNo(),
): Promise<{ id: string; code: ConnectionDto; account: number }> {
  const { projectId, code } = await createProjectWith(world.owner.page, {
    connect: { method: 'app', account },
    repo: REPO_P1,
    triggerMode: mode,
    codeTriggerMode: mode,
  });
  return { id: projectId, code, account };
}

/** A new ticket of `kind` on the fake host at `repoPath`. */
async function addTicket(repoPath: string, number: number, kind: 'issue' | 'pr', title: string): Promise<void> {
  await ok(
    await world.owner.page.request.post('/dev/fake/tickets', { data: { repoPath, number, kind, title } }),
    201,
    'fake ticket',
  );
}

const ticketNumber = (): number => randomInt(100_000, 1_000_000_000);

test.describe('BR-6, BR-14: one connection for both sides', () => {
  test('BR-6: a webhook delivery heard on the board side ends the wait for a first comment on the repository too', async () => {
    const p = await sharedProject('webhook');
    await openAgent(world.owner.page, world.slug, p.id, 'github');
    const page = world.owner.page;
    const noComment = 'No comment yet. Write one to test it.';
    await expect(sideBlock(page, 'Repository')).toContainText(noComment);

    const number = ticketNumber();
    await addTicket(REPO_P1, number, 'issue', `mx shared delivery ${TAG}`);
    await postFakeComment(page.request, {
      side: 'code',
      repoPath: REPO_P1,
      ticketRef: String(number),
      body: 'just a comment',
      authorHandle: 'someone',
      projectId: p.id,
    });
    await page.reload();

    await expect(sideBlock(page, 'Board')).toBeVisible();
    await expect(sideBlock(page, 'Repository')).toBeVisible();
    await expect(sideBlock(page, 'Board')).not.toContainText(noComment);
    await expect(sideBlock(page, 'Repository')).not.toContainText(noComment);
  });

  test('BR-14: a rate limit of the board poll shows on the repository block too', async () => {
    const p = await sharedProject('polling');
    const client = new pg.Client({ connectionString: DATABASE_URL });
    await client.connect();
    try {
      // The fake provider never limits a poll: the board cursor is put in the state the worker would leave.
      await client.query(
        `INSERT INTO poll_cursors (project_id, side, org_id, since, last_polled_at, next_poll_at, paused_reason)
         VALUES ($1, 'board', $2, now() - interval '1 hour', now(), now() + interval '1 hour', 'rate_limited')
         ON CONFLICT (project_id, side) DO UPDATE SET since = excluded.since, last_polled_at = excluded.last_polled_at,
           next_poll_at = excluded.next_poll_at, paused_reason = excluded.paused_reason`,
        [p.id, world.orgId],
      );
    } finally {
      await client.end();
    }
    await openAgent(world.owner.page, world.slug, p.id, 'github');

    for (const side of ['Repository', 'Board'] as const) {
      await expect(sideBlock(world.owner.page, side)).toContainText(/is limiting requests/);
    }
  });

  test('BR-6, BR-17: a personal token has a webhook per repository, so one repository does not vouch for another', async () => {
    const page = world.owner.page;
    const { projectId, code } = await createProjectWith(page, {
      connect: { method: 'token' },
      repo: REPO_P1,
      triggerMode: 'webhook',
      codeTriggerMode: 'webhook',
    });
    const boardRepo = 'dev/demo-3';
    for (const data of [{ board: { connectionId: code.id, path: boardRepo } }, { triggerMode: 'webhook' }]) {
      await ok(await page.request.patch(`/api/projects/${projectId}`, { data }), 200, 'board on another repository');
    }
    const number = ticketNumber();
    await addTicket(REPO_P1, number, 'issue', `mx token delivery ${TAG}`);
    await postFakeComment(page.request, {
      side: 'code',
      repoPath: REPO_P1,
      ticketRef: String(number),
      body: 'just a comment',
      authorHandle: 'someone',
      projectId,
    });
    await openAgent(page, world.slug, projectId, 'github');

    const noComment = 'No comment yet. Write one to test it.';
    await expect(sideBlock(page, 'Board')).toContainText(noComment);
    await expect(sideBlock(page, 'Repository')).not.toContainText(noComment);

    const pane = await openSidePane(page, 'Board');
    await pickOption(sidePane(page, 'Board'), 'Trigger mode', 'Polling');
    await expect(pane).toContainText("Delete the old webhook in Fake's settings.");
    await expect(pane).not.toContainText('Keep the webhook');
  });

  test('BR-13: a personal token on two repositories is told each repository needs its own webhook', async () => {
    const page = world.owner.page;
    const { projectId, code } = await createProjectWith(page, {
      connect: { method: 'token' },
      repo: REPO_P1,
      triggerMode: 'webhook',
      codeTriggerMode: 'webhook',
    });
    for (const data of [{ board: { connectionId: code.id, path: 'dev/demo-3' } }, { triggerMode: 'webhook' }]) {
      await ok(await page.request.patch(`/api/projects/${projectId}`, { data }), 200, 'board on another repository');
    }
    await openAgent(page, world.slug, projectId, 'github');

    const pane = await openSidePane(page, 'Board');
    const note =
      'The repository uses this connection too. Each repository needs its own webhook, and this trigger mode is only for the board.';
    await expect(pane).toContainText(note);
    await expect(pane).not.toContainText('set up once for both');

    await pickOption(sidePane(page, 'Board'), 'Trigger mode', 'Polling');
    await expect(pane).toContainText("Delete the old webhook in Fake's settings.");
    await expect(pane).toContainText(note);
  });

  test('BR-14: a check whose saved position is later than the check still shows as Last checked', async () => {
    const p = await sharedProject('polling');
    const client = new pg.Client({ connectionString: DATABASE_URL });
    await client.connect();
    try {
      // What a poll leaves when a comment arrives while it runs, or the provider's clock is ahead.
      await client.query(
        `INSERT INTO poll_cursors (project_id, side, org_id, since, last_polled_at)
         VALUES ($1, 'board', $2, now() + interval '1 hour', now())
         ON CONFLICT (project_id, side) DO UPDATE SET since = excluded.since, last_polled_at = excluded.last_polled_at`,
        [p.id, world.orgId],
      );
    } finally {
      await client.end();
    }
    await openAgent(world.owner.page, world.slug, p.id, 'github');

    await expect(sideBlock(world.owner.page, 'Board').getByText(/Last checked /)).toBeVisible();
  });
});

test.describe('BR-3: the side rule when the board moves or two projects share a repository', () => {
  test('BR-3: an issue command posted before the board moved onto the repository still starts its run', async () => {
    const { owner, mem } = world;
    const p = await mixedProject({ board: 'polling', code: 'polling', runnable: true });
    const commenter = await mapPerson(owner, p.id, p.code.id, mem);
    await openAgent(owner.page, world.slug, p.id, 'github');
    await checkNow(owner.page, 'Repository').click();
    await expect(sideBlock(owner.page, 'Repository').getByText(/Last checked /)).toBeVisible({ timeout: 60_000 });

    const number = ticketNumber();
    await addTicket(REPO_P1, number, 'issue', `mx before the move ${TAG}`);
    await postFakeComment(owner.page.request, {
      side: 'code',
      repoPath: REPO_P1,
      ticketRef: String(number),
      body: `${TRIGGER} --fake-exit-ok`,
      authorHandle: commenter.login,
      authorId: commenter.id,
      projectId: p.id,
      deliver: 'poll',
    });
    await setProjectSides(owner.page, p.id, { board: { connection: p.code, path: REPO_P1 } });

    await expect.poll(async () => (await runsOf(p.id)).length, { timeout: 90_000 }).toBe(1);
    started.push(...(await runsOf(p.id)));
  });

  test('BR-3: one issue command reaches the project that uses the repository as its board and the one that does not', async () => {
    const { owner, mem } = world;
    const asBoard = await sharedProject('webhook');
    const email = `mx-${TAG}-two@board.test`;
    const other = await createProjectWith(owner.page, {
      connect: { method: 'app', account: asBoard.account },
      repo: REPO_P1,
      board: { path: REPO_P2, fields: { email, apiKey: `fake-secret-${randomBytes(6).toString('hex')}` } },
      triggerMode: 'polling',
      codeTriggerMode: 'webhook',
    });
    await makeRunnable(owner.page, world.orgId, asBoard.id);
    await makeRunnable(owner.page, world.orgId, other.projectId);
    const { providerUserId, providerLogin } = newProviderUser();
    for (const [projectId, connectionId] of [
      [asBoard.id, asBoard.code.id],
      [other.projectId, other.code.id],
    ] as const) {
      await mapProviderUser(owner.page.request, {
        projectId,
        connectionId,
        providerUserId,
        login: providerLogin,
        userId: mem.userId,
      });
    }

    const number = ticketNumber();
    await addTicket(REPO_P1, number, 'issue', `mx two projects ${TAG}`);
    await postFakeComment(owner.page.request, {
      side: 'code',
      repoPath: REPO_P1,
      ticketRef: String(number),
      body: `${TRIGGER} --fake-exit-ok`,
      authorHandle: providerLogin,
      authorId: providerUserId,
      projectId: asBoard.id,
    });

    for (const projectId of [asBoard.id, other.projectId]) {
      await expect.poll(async () => (await runsOf(projectId)).length, { timeout: 60_000 }).toBe(1);
      started.push(...(await runsOf(projectId)));
    }
  });
});

test.describe('BR-4: a board ticket and a repository issue with the same ref', () => {
  test('BR-4: the search and the run chain keep the two apart', async () => {
    const { owner, mem } = world;
    const account = accountNo();
    const email = `mx-${TAG}-ref@board.test`;
    const { projectId, code, board } = await createProjectWith(owner.page, {
      connect: { method: 'app', account },
      repo: REPO_P1,
      board: { path: REPO_P2, fields: { email, apiKey: `fake-secret-${randomBytes(6).toString('hex')}` } },
      triggerMode: 'polling',
      codeTriggerMode: 'webhook',
    });
    await createManagedWebhook(owner.page, projectId, board);
    await ok(
      await owner.page.request.patch(`/api/projects/${projectId}`, { data: { triggerMode: 'webhook' } }),
      200,
      'set the board to Webhook',
    );
    await makeRunnable(owner.page, world.orgId, projectId);
    const onBoard = await mapPerson(owner, projectId, board.id, mem);
    const onCode = await mapPerson(owner, projectId, code.id, mem);

    const number = ticketNumber();
    const comment = async (side: 'board' | 'code', title: string, as: Commenter): Promise<RunDto> => {
      const repoPath = side === 'board' ? REPO_P2 : REPO_P1;
      await addTicket(repoPath, number, 'issue', title);
      const res = await postFakeComment(owner.page.request, {
        side,
        repoPath,
        ticketRef: String(number),
        body: `${TRIGGER} --fake-exit-ok`,
        authorHandle: as.login,
        authorId: as.id,
        projectId,
      });
      expect(res.runId, `comment outcome ${res.outcome}`).toBeTruthy();
      started.push(res.runId ?? '');
      return runOf(mem.page, res.runId ?? '');
    };
    const boardRun = await comment('board', `zebra board ticket ${TAG}`, onBoard);
    const codeRun = await comment('code', `walrus repository issue ${TAG}`, onCode);
    expect(boardRun.ticket?.ref, 'both sides use one ref').toBe(codeRun.ticket?.ref);

    const res = await owner.page.request.get(`/api/projects/${projectId}/runs?filter=all&q=zebra`);
    const found = z.object({ items: z.array(z.object({ id: z.string() })) }).parse(await ok(res, 200, 'run search'));
    expect(found.items.map((r) => r.id)).toEqual([boardRun.id]);

    await owner.page.goto(`/o/${world.slug}/p/${projectId}/runs/${boardRun.number}`);
    await expect(owner.page.getByText('Chain on this ticket')).toBeVisible({ timeout: 30_000 });
    await expect(owner.page.locator(`a[href$="/p/${projectId}/runs/${codeRun.number}"]`)).toHaveCount(0);
  });
});
