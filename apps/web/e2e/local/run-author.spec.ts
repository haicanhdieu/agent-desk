import { randomBytes, randomInt } from 'node:crypto';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { AgentDto, RuleDto, RunListResponse } from '@agentdesk/contracts';
import pg from 'pg';
import { z } from 'zod';
import {
  AMPLE_LIMITS,
  API,
  FAKE_STATE_DIR,
  PLACEHOLDER_RE,
  addBrokerCalls,
  addFakeBoardTicket,
  brokerCalls,
  asPlatformAdmin,
  createOrg,
  createProjectWith,
  echoEnv,
  fakeChangeRequests,
  fakeHostsUrl,
  inviteAndSignIn,
  mapProviderUser,
  newProviderUser,
  ok,
  podLogLines,
  postBotComment,
  postFakeComment,
  readIdentityLine,
  reportPushedBranches,
  runOf,
  seedOrgLimits,
  seedProjectLimits,
  setRunnerSize,
  waitForStatus,
} from './helpers';
import { REPO_P1 } from './rbac-cast';

/*
 * Local end-to-end for the commit identity across a follow-up (ADR-0105: BR-34,
 * TC-34.1 and TC-34.2). Person A comments on a board ticket; run 1 starts owned by A and logs the git identity it
 * commits as (the pod log line `agentdesk: git identity <name> <email>`; the fake pod runs no git, the real commit is
 * proved in the worker integration tests). The desk's bot then comments on a change request of the same project; run 2
 * starts owned by A (run 1, which claimed the comment, is its origin) and must log the same identity.
 *
 * The run list does not expose a run's origin (`originRunId` lives in the database; `packages/core/test/intake.int.test.ts`
 * proves it), so the cases assert the follow-up run's owner and identity at the surface.
 *
 * TC-703.6 is the "Authorized by" line (ADR-0105): the pod opens a change request through the broker and the worker
 * writes the line through the code plugin. The fake pod runs no runner hook, so the spec appends the lines the runner
 * would print (the pushed branch, the edited change request).
 */

test.describe.configure({ timeout: 300_000 });

const TRIGGER = '/author-run';
const RUNNER = { cpuMillicores: 500, memoryMiB: 1024 };
const BOT = 'agentdesk[bot]';
const IDENTITY_PREFIX = 'agentdesk: git identity ';

interface World {
  pa: APIRequestContext;
  owner: Page;
  /** A: an org-wide member with run:create. */
  a: { page: Page; handle: string; userId: string };
  projectId: string;
  boardPath: string;
  /** A's account on the board connection (what the board comment is written as). */
  boardAccount: { providerUserId: string; providerLogin: string };
  /** A's account on the code connection, when mapped. */
  codeAccount: { providerUserId: string; providerLogin: string } | null;
}

let world: World | undefined;
const contexts: BrowserContext[] = [];
let started: string[] = [];

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

test.afterEach(async () => {
  const done = world;
  world = undefined;
  if (done) for (const run of started) await done.owner.request.post(`/api/runs/${run}/cancel`).catch(() => null);
  started = [];
  await Promise.all(contexts.splice(0).map((c) => c.close().catch(() => null)));
  await done?.pa.dispose().catch(() => null);
});

/** One org: an owner, member A, a code connection and a board connection, one project on both, A mapped on the board (and, when asked, on the code connection). */
async function buildWorld(browser: Browser, opts: { mapCode: boolean }): Promise<World> {
  const pa = await asPlatformAdmin();
  try {
    const tag = randomBytes(4).toString('hex');
    const org = await createOrg(pa, `Author ${tag}`, `author-${tag}`);
    await seedOrgLimits(pa, org.id, AMPLE_LIMITS);
    const join = async (handle: string, role: 'owner' | 'member') => {
      const ctx = await browser.newContext();
      contexts.push(ctx);
      const page = await ctx.newPage();
      const { userId } = await inviteAndSignIn(page, pa, org.id, handle, role, { type: 'org' });
      return { page, handle, userId };
    };
    const owner = await join(`author-o-${tag}`, 'owner');
    const a = await join(`author-a-${tag}`, 'member');

    const boardPath = 'dev/demo';
    // Both sides are saved as Webhook: the steps below deliver webhooks to each (a side left out is Polling since #451,
    // and a webhook delivery to a polling side is ignored).
    const { projectId, code, board } = await createProjectWith(owner.page, {
      connect: { method: 'app', account: randomInt(100_000, 999_999) },
      repo: REPO_P1,
      board: { path: boardPath },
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

    const boardAccount = newProviderUser();
    await mapProviderUser(api, {
      projectId,
      connectionId: board.id,
      providerUserId: boardAccount.providerUserId,
      login: boardAccount.providerLogin,
      userId: a.userId,
    });
    let codeAccount: World['codeAccount'] = null;
    if (opts.mapCode) {
      codeAccount = newProviderUser();
      await mapProviderUser(api, {
        projectId,
        connectionId: code.id,
        providerUserId: codeAccount.providerUserId,
        login: codeAccount.providerLogin,
        userId: a.userId,
      });
    }
    return { pa, owner: owner.page, a, projectId, boardPath, boardAccount, codeAccount };
  } catch (error) {
    await Promise.all(contexts.splice(0).map((c) => c.close().catch(() => null)));
    await pa.dispose().catch(() => null);
    throw error;
  }
}

/** The identity line a run's pod logged (waits for the pod to write it). */
async function identityOf(runId: string): Promise<{ name: string; email: string }> {
  await expect
    .poll(async () => (await podLogLines(runId)).some((l) => l.startsWith(IDENTITY_PREFIX)), {
      timeout: 60_000,
      intervals: [500, 1000],
    })
    .toBe(true);
  return readIdentityLine(runId);
}

const DATABASE_URL =
  process.env['AGENTDESK_E2E_DATABASE_URL'] ?? 'postgres://postgres:postgres@localhost:54329/agentdesk';

/** Given: run `runId` posted the comment `commentId` (the claim the worker stores from the pod's `posted` line). */
async function claimComment(runId: string, commentId: string): Promise<void> {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    const result = await client.query(
      `INSERT INTO run_comment_claims (org_id, project_id, run_id, comment_id)
       SELECT org_id, project_id, id, $2 FROM runs WHERE id = $1`,
      [z.uuid().parse(runId), commentId],
    );
    expect(result.rowCount, 'the claim row was stored').toBe(1);
  } finally {
    await client.end();
  }
}

/** Steps 1 to 4: A comments on a board ticket, the bot comments on a change request; returns both runs' ids and identities. */
async function runBoth(w: World): Promise<{
  run1: string;
  run2: string;
  identity1: { name: string; email: string };
  identity2: { name: string; email: string };
}> {
  const api = w.owner.request;
  // 1. Post a command on the board ticket as A's board account.
  const boardTicket = await addFakeBoardTicket(w.owner, w.boardPath);
  const first = await postFakeComment(api, {
    side: 'board',
    repoPath: w.boardPath,
    ticketRef: boardTicket,
    body: TRIGGER,
    authorHandle: w.boardAccount.providerLogin,
    authorId: w.boardAccount.providerUserId,
    projectId: w.projectId,
    deliver: 'webhook',
  });
  expect(first.runId, `board comment outcome ${first.outcome}`).toBeTruthy();
  const run1 = first.runId ?? '';
  started.push(run1);
  // 2. Wait for run 1 (active: it is then the origin of a bot comment); read its identity line.
  await waitForStatus(w.a.page, run1, 'idle', 90_000);
  expect((await runOf(w.a.page, run1)).ownerUserId, 'run 1 is owned by A').toBe(w.a.userId);
  const identity1 = await identityOf(run1);

  // 3. Post a command comment as the desk's bot on a change request of the project.
  const number = randomInt(100_000, 1_000_000_000);
  await ok(
    await api.post('/dev/fake/tickets', {
      data: { repoPath: REPO_P1, number, kind: 'pr', title: `follow-up ${randomBytes(3).toString('hex')}` },
    }),
    201,
    'fake change request',
  );
  const second = await postBotComment(api, {
    side: 'code',
    repoPath: REPO_P1,
    ticketRef: String(number),
    body: TRIGGER,
    authorHandle: BOT,
    authorKind: 'bot',
    projectId: w.projectId,
    deliver: 'webhook',
  });
  expect(second.outcome, 'the bot command is held until run 1 claims the comment').toBe('pending_owner');
  await claimComment(run1, second.commentId);
  // The claim resolves the held command: the follow-up run appears for the change request.
  let run2 = '';
  await expect
    .poll(
      async () => {
        const runs = RunListResponse.parse(
          await ok(await api.get(`/api/projects/${w.projectId}/runs?filter=all&pageSize=100`), 200, 'run list'),
        ).items;
        run2 = runs.find((r) => r.id !== run1 && (r.ticket?.ref ?? '').replace(/^#/, '') === String(number))?.id ?? '';
        return run2 !== '';
      },
      { timeout: 90_000, intervals: [500, 1000], message: 'the held follow-up run starts' },
    )
    .toBe(true);
  started.push(run2);
  // 4. Wait for run 2; read its identity line.
  await waitForStatus(w.a.page, run2, 'idle', 90_000);
  const identity2 = await identityOf(run2);
  return { run1, run2, identity1, identity2 };
}

test.describe('BR-34: the same identity across a follow-up', () => {
  test('TC-34.1: A mapped on the board and the code connection: run 1 shows the code identity, the bot follow-up run 2 is owned by A and shows the same', async ({
    browser,
  }) => {
    world = await buildWorld(browser, { mapCode: true });
    const w = world;
    const { run1, run2, identity1, identity2 } = await runBoth(w);
    expect(run2, 'the follow-up is a new run').not.toBe(run1);
    // The fake code plugin's identity of a provider user: the login and `<login>@users.noreply.fake.invalid`.
    const codeLogin = w.codeAccount?.providerLogin ?? '';
    expect(codeLogin, 'A has a code mapping').not.toBe('');
    const code = { name: codeLogin, email: `${codeLogin}@users.noreply.fake.invalid` };
    expect(identity1, "run 1 shows A's code-connection name and email").toEqual(code);
    expect(identity1, "run 1 does not show A's Agent Desk identity").not.toEqual({
      name: w.a.handle,
      email: `${w.a.handle}@dev.local`,
    });
    expect((await runOf(w.a.page, run2)).ownerUserId, 'run 2 is owned by A').toBe(w.a.userId);
    expect(identity2, "run 2 shows A's code-connection name and email, the same as run 1").toEqual(code);
    expect(identity2, 'run 2 shows the same identity as run 1').toEqual(identity1);
  });

  test("TC-34.2: A without a code mapping: both runs show A's Agent Desk name and email", async ({ browser }) => {
    world = await buildWorld(browser, { mapCode: false });
    const w = world;
    const { run2, identity1, identity2 } = await runBoth(w);
    const desk = { name: w.a.handle, email: `${w.a.handle.toLowerCase()}@dev.local` };
    expect(identity1, "run 1 shows A's Agent Desk name and email").toEqual(desk);
    expect((await runOf(w.a.page, run2)).ownerUserId, 'run 2 is owned by A').toBe(w.a.userId);
    expect(identity2, "run 2 shows A's Agent Desk name and email").toEqual(desk);
  });
});

/** Given: someone rewrote the description of the change request of `branch` (the fake host has no edit route). */
async function editChangeRequest(repo: string, branch: string, message: string): Promise<void> {
  const file = `${FAKE_STATE_DIR}/change-requests.jsonl`;
  const Row = z.object({ repoPath: z.string(), sourceBranch: z.string() }).passthrough();
  let edited = 0;
  const lines = (await readFile(file, 'utf8')).split('\n').map((line) => {
    if (line.trim() === '') return line;
    const row = Row.parse(JSON.parse(line));
    if (row.repoPath !== repo || row.sourceBranch !== branch) return line;
    edited += 1;
    return JSON.stringify({ ...row, message });
  });
  expect(edited, 'one change request was edited').toBe(1);
  await writeFile(file, lines.join('\n'));
}

test.describe('the Authorized by line', () => {
  test('TC-703.6: a change request the run opens ends with one Authorized by line naming the run owner, also after an edit that removed it', async ({
    browser,
  }) => {
    world = await buildWorld(browser, { mapCode: true });
    const w = world;
    const login = w.codeAccount?.providerLogin ?? '';
    expect(login, 'A has a code mapping').not.toBe('');

    // A starts a run; its prompt makes the fake pod print the code host placeholder it holds.
    const first = await postFakeComment(w.owner.request, {
      side: 'board',
      repoPath: w.boardPath,
      ticketRef: await addFakeBoardTicket(w.owner, w.boardPath),
      body: `${TRIGGER} --fake-echo-env=GH_TOKEN`,
      authorHandle: w.boardAccount.providerLogin,
      authorId: w.boardAccount.providerUserId,
      projectId: w.projectId,
      deliver: 'webhook',
    });
    expect(first.runId, `board comment outcome ${first.outcome}`).toBeTruthy();
    const runId = first.runId ?? '';
    started.push(runId);
    await waitForStatus(w.a.page, runId, 'idle', 90_000);
    let placeholder: string | null = null;
    await expect.poll(async () => (placeholder = await echoEnv(runId, 'GH_TOKEN')), { timeout: 90_000 }).not.toBeNull();
    expect(placeholder, 'GH_TOKEN in the pod').toMatch(PLACEHOLDER_RE);

    // The pod opens a change request, with a line of its own that names someone else.
    const branch = `e2e/authorized-${randomBytes(4).toString('hex')}`;
    await addBrokerCalls(runId, [
      {
        name: 'pull',
        method: 'POST',
        url: fakeHostsUrl(`/scm/${REPO_P1}/pulls`),
        headers: { Authorization: `Bearer ${placeholder ?? ''}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          sourceBranch: branch,
          targetBranch: 'main',
          title: 'authorized by',
          message: 'Fixes it.\n\nAuthorized by `mallory`',
        }),
      },
    ]);
    let opened: { status: number | 'error'; body: string } | undefined;
    await expect
      .poll(async () => (opened = (await brokerCalls(runId)).find((c) => c.name === 'pull'))?.status, {
        timeout: 90_000,
        intervals: [200, 500, 1000],
      })
      .toBe(201);
    const { id } = z.object({ id: z.string() }).parse(JSON.parse(opened?.body ?? ''));

    const description = async (): Promise<string | undefined> =>
      (await fakeChangeRequests(REPO_P1)).find((c) => c.sourceBranch === branch)?.message;
    const line = `Authorized by \`${login}\``;

    await reportPushedBranches(runId, [branch]);
    await expect.poll(description, { timeout: 60_000 }).toBe(`Fixes it.\n\n${line}`);

    // An edit removes the line; the runner reports the edited change request.
    await editChangeRequest(REPO_P1, branch, 'Rewritten without the line.');
    const edited = Buffer.from(JSON.stringify([id])).toString('base64');
    await appendFile(`${FAKE_STATE_DIR}/kube/run-${runId}/log`, `agentdesk: change-request ${edited}\n`);
    await expect.poll(description, { timeout: 60_000 }).toBe(`Rewritten without the line.\n\n${line}`);
  });
});
