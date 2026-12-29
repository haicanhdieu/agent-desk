import { createHash, randomBytes } from 'node:crypto';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { z } from 'zod';
import {
  AccessDto,
  AgentDto,
  IgnoredEventDto,
  RuleDto,
  RunListResponse,
  RunLogResponse,
  SetupScriptDto,
  SetupTestDto,
  pageOf,
} from '@agentdesk/contracts';
import {
  AMPLE_LIMITS,
  API,
  FAKE_GATEWAY_HOST_PORT,
  FAKE_GATEWAY_SECRET_VALUE,
  FAKE_HOSTS_PORT,
  FAKE_STATE_DIR,
  PLACEHOLDER_RE,
  REPO,
  addBrokerCalls,
  addFakeBoardTicket,
  addFakeTicket,
  asPlatformAdmin,
  addOthersChangeRequest,
  brokerCalls,
  brokerLogOf,
  cancelRun,
  createBareProject,
  createProjectWith,
  defaultRunnerId,
  echoEnv,
  fakeCardComments,
  fakeChangeRequests,
  fakeGatewayHostUrl,
  fakeHostsUrl,
  grant,
  inviteAndSignIn,
  fakePushedBranches,
  mapProviderUser,
  newProviderUser,
  ok,
  platformOrgIdBySlug,
  podLogLines,
  postFakeComment,
  projectFor,
  providerNameOf,
  reportPushedBranches,
  revoke,
  runHeader,
  runOf,
  seedProjectLimits,
  setRunnerSize,
  waitForSideRegistration,
  waitForStatus,
  type BrokerCallResult,
  type BrokerCallSpec,
  type BrokerLogLine,
  type PodKind,
} from './helpers';

/*
 * Local end-to-end for runs through the credential broker (ADR-0107: BR-2, BR-3, BR-4, BR-6, BR-7, BR-28). The stack
 * runs the broker process with the dev fake hosts on https://localhost:${FAKE_HOSTS_PORT} (the fake code host under
 * /scm/, the fake board under /board/). The fake pod holds only placeholders; every call the agent would make (clone,
 * push, read a card) is a `--fake-broker-calls` request that goes through the broker with the placeholder the pod holds.
 * That placeholder is random per run and is not in the Job spec on disk, so each case starts its run with
 * `--fake-echo-env=<NAME>` in the trigger comment, reads the placeholder from the pod log, then hands the pod its calls
 * with `addBrokerCalls`.
 *
 * One project: code on `fake` (repository dev/demo, R), board on `fake-board` (board dev/demo-2, B). R2 is dev/demo-2
 * on the code host, B2 is dev/demo-3 on the board. BR-5, BR-9 and BR-29 are not e2e (the spec's own e2e section).
 * The fake board keeps no card description and the fake code host no files, so TC-6.x put the placeholder text in the
 * comment or change request body directly. The fake pod prints no `agentdesk: pushed` line after a push (the real
 * runner does), so TC-714.2 appends it to the pod log. A change request the pod opens through the broker is linked to
 * its run from the broker's own read of the reply. Nor does it print `agentdesk: posted` for a comment posted
 * through the broker, so in the TC-703 cases only the broker can have linked the comment to its run.
 */
test.describe.configure({ timeout: 300_000, mode: 'serial' });

const TRIGGER = '/bk-run';
const DATABASE_URL =
  process.env['AGENTDESK_E2E_DATABASE_URL'] ?? 'postgres://postgres:postgres@localhost:54329/agentdesk';
const BOARD_B = 'dev/demo-2';
const BOARD_B2 = 'dev/demo-3';
const REPO_R2 = 'dev/demo-2';
const RUNNER = { cpuMillicores: 500, memoryMiB: 1024 };

interface World {
  page: Page;
  handle: string;
  projectId: string;
  codeConnectionId: string;
  codeAuthor: { providerUserId: string; providerLogin: string };
  boardAuthor: { providerUserId: string; providerLogin: string };
  /** The board connection's real key: it must never reach the pod or a comment. */
  boardKey: string;
  /** The agent credential's real value: it must never reach the pod. */
  agentKey: string;
}

let world: World;
const started: string[] = [];

test.beforeAll(async ({ browser, request }) => {
  test.setTimeout(300_000);
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
  world = await makeWorld(await (await browser.newContext()).newPage());
});

/** A new project of the shared org: code and board connected, an agent credential and the trigger rule. */
async function makeWorld(page: Page): Promise<World> {
  const { handle } = await projectFor(page);
  const boardKey = `fake-secret-bk${randomBytes(4).toString('hex')}`;
  const { projectId, code, board } = await createProjectWith(page, {
    connect: { method: 'app', account: 100_000 + Math.floor(Math.random() * 800_000) },
    repo: REPO,
    board: { path: BOARD_B, fields: { apiKey: boardKey } },
    triggerMode: 'webhook',
    codeTriggerMode: 'webhook',
  });
  await waitForSideRegistration(page, projectId, 'board', 'registered');
  const api = page.request;
  const pa = await asPlatformAdmin();
  try {
    await seedProjectLimits(api, await platformOrgIdBySlug(pa, handle), projectId, AMPLE_LIMITS);
  } finally {
    await pa.dispose();
  }
  await setRunnerSize(api, projectId, RUNNER);
  const agent = AgentDto.parse(await ok(await api.get(`/api/projects/${projectId}/agent`), 200, 'agent'));
  const agentKey = `sk-ant-e2e-${randomBytes(8).toString('hex')}`;
  await ok(
    await api.put(`/api/agents/${agent.id}/credential`, {
      data: { type: 'api_key', value: agentKey },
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
  const userId = AccessDto.parse(await ok(await api.get('/api/me/access'), 200, 'me access')).userId;
  const codeAuthor = newProviderUser();
  const boardAuthor = newProviderUser();
  await mapProviderUser(api, {
    projectId,
    connectionId: code.id,
    providerUserId: codeAuthor.providerUserId,
    login: codeAuthor.providerLogin,
    userId,
  });
  await mapProviderUser(api, {
    projectId,
    connectionId: board.id,
    providerUserId: boardAuthor.providerUserId,
    login: boardAuthor.providerLogin,
    userId,
  });
  return { page, handle, projectId, codeConnectionId: code.id, codeAuthor, boardAuthor, boardKey, agentKey };
}

test.afterAll(async () => {
  if (world === undefined) return;
  for (const runId of started) await cancelRun(world.page, runId).catch(() => null);
  await world.page
    .context()
    .close()
    .catch(() => null);
});

/**
 * A run started from the code side by a comment on a change request of R (BR-34). Its comment carries `flags`.
 */
async function startCodeRun(flags: string, w: World = world): Promise<{ runId: string; ticketRef: string }> {
  const { page, projectId, codeAuthor } = w;
  const ticketRef = String(await addFakeTicket(page, 'pr'));
  const res = await postFakeComment(page.request, {
    side: 'code',
    repoPath: REPO,
    ticketRef,
    body: `${TRIGGER} ${flags}`,
    authorHandle: codeAuthor.providerLogin,
    authorId: codeAuthor.providerUserId,
    projectId,
  });
  expect(res.runId, `comment outcome ${res.outcome}`).toBeTruthy();
  started.push(res.runId ?? '');
  return { runId: res.runId ?? '', ticketRef };
}

/** A run on a new board card C of B: its trigger comment carries `flags`. */
async function startBoardRun(
  flags: string,
  cardOpts: { comments?: string[] } = {},
  w: World = world,
): Promise<{ runId: string; card: string }> {
  const { page, projectId, boardAuthor } = w;
  const card = await addFakeBoardTicket(page, BOARD_B);
  for (const body of cardOpts.comments ?? []) await commentOnCard(card, body, w);
  const res = await postFakeComment(page.request, {
    side: 'board',
    repoPath: BOARD_B,
    ticketRef: card,
    body: `${TRIGGER} ${flags}`,
    authorHandle: boardAuthor.providerLogin,
    authorId: boardAuthor.providerUserId,
    projectId,
  });
  expect(res.runId, `comment outcome ${res.outcome}`).toBeTruthy();
  started.push(res.runId ?? '');
  return { runId: res.runId ?? '', card };
}

/** A plain comment on a board card, as a person (it starts no run: no command in it). */
async function commentOnCard(card: string, body: string, w: World = world): Promise<void> {
  await postFakeComment(w.page.request, {
    side: 'board',
    repoPath: BOARD_B,
    ticketRef: card,
    body,
    authorHandle: 'e2e-1',
    authorId: 'fake-user-1',
    projectId: w.projectId,
    deliver: 'poll',
  });
}

/** The placeholder the pod holds in env variable `name`, read through `--fake-echo-env` and checked to be one. */
async function placeholderOf(runId: string, name: string): Promise<string> {
  let seen: string | null = null;
  await expect
    .poll(async () => (seen = await echoEnv(runId, name)), { timeout: 90_000, intervals: [200, 500, 1000] })
    .not.toBeNull();
  expect(seen, `${name} in the pod`).toMatch(PLACEHOLDER_RE);
  return seen ?? '';
}

/** Hands the pod `calls`, waits for each result line and returns them by call name. */
async function callThroughBroker(
  runId: string,
  calls: BrokerCallSpec[],
  kind: PodKind = 'run',
): Promise<Record<string, BrokerCallResult>> {
  await addBrokerCalls(runId, calls, kind);
  const names = calls.map((c) => c.name);
  await expect
    .poll(async () => (await brokerCalls(runId, kind)).filter((r) => names.includes(r.name)).length, {
      timeout: 90_000,
      intervals: [200, 500, 1000],
    })
    .toBe(names.length);
  const got = await brokerCalls(runId, kind);
  return Object.fromEntries(names.map((n) => [n, got.find((r) => r.name === n) as BrokerCallResult]));
}

const JSON_HEADERS = { 'content-type': 'application/json' };
const bearer = (placeholder: string): Record<string, string> => ({ Authorization: `Bearer ${placeholder}` });
const scmCall = (name: string, method: string, path: string, placeholder: string, body?: unknown): BrokerCallSpec => ({
  name,
  method,
  url: fakeHostsUrl(`/scm/${path}`),
  headers: body === undefined ? bearer(placeholder) : { ...bearer(placeholder), ...JSON_HEADERS },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const boardCall = (
  name: string,
  method: string,
  path: string,
  placeholder: string,
  body?: unknown,
): BrokerCallSpec => ({
  name,
  method,
  url: fakeHostsUrl(`/board/${path}${path.includes('?') ? '&' : '?'}key=${encodeURIComponent(placeholder)}`),
  ...(body === undefined ? {} : { headers: JSON_HEADERS, body: JSON.stringify(body) }),
});
const parsed = <T extends z.ZodType>(schema: T, result: BrokerCallResult | undefined): z.infer<T> =>
  schema.parse(JSON.parse(result?.body ?? ''));

test.describe('BR-2: clone, push and change request through the broker', () => {
  test('TC-2.1: the pod clones R, pushes a new branch and opens a change request, each succeeds, and the run detail shows the change request', async () => {
    const { runId } = await startCodeRun('--fake-echo-env=GH_TOKEN');
    const placeholder = await placeholderOf(runId, 'GH_TOKEN');
    const branch = `e2e/broker-${randomBytes(4).toString('hex')}`;
    const done = await callThroughBroker(runId, [
      scmCall('clone', 'GET', REPO, placeholder),
      scmCall('push', 'POST', `${REPO}/push`, placeholder, { branch }),
      scmCall('pull', 'POST', `${REPO}/pulls`, placeholder, {
        sourceBranch: branch,
        targetBranch: 'main',
        title: 'e2e through the broker',
        message: 'opened by the fake pod',
      }),
    ]);
    expect(done['clone']?.status, 'clone').toBe(200);
    expect(done['push']?.status, 'push').toBe(201);
    expect(done['pull']?.status, 'change request').toBe(201);

    await expect
      .poll(async () => (await runOf(world.page, runId)).changeRequest, { timeout: 60_000, intervals: [500, 1000] })
      .not.toBeNull();
    const run = await runOf(world.page, runId);
    await world.page.goto(`/o/${world.handle}/p/${world.projectId}/runs/${run.number}`);
    const cr = run.changeRequest;
    if (cr === null) throw new Error('the run has no change request');
    // The run's own change request: its ref in the "opened" line and its own link, not any text that says "opened".
    await expect(world.page.getByText('opened', { exact: false }).filter({ hasText: cr.ref }).first()).toBeVisible();
    // The header's icon link is "Open <ref> in <provider>"; pick it by its target.
    await expect(
      world.page
        .getByRole('link', { name: /^Open .+ in / })
        .and(world.page.locator(`a[href="${cr.url}"]`))
        .first(),
    ).toBeVisible();
    expect(cr.url).toMatch(/^https:\/\//);
    await expect(world.page.getByText('No change request yet')).toHaveCount(0);
  });

  test('TC-714.1: a change request opened through the broker with no output groups under the issue of its run', async () => {
    const issue = String(await addFakeTicket(world.page, 'issue'));
    const res = await postFakeComment(world.page.request, {
      side: 'code',
      repoPath: REPO,
      ticketRef: issue,
      body: `${TRIGGER} --fake-echo-env=GH_TOKEN`,
      authorHandle: world.codeAuthor.providerLogin,
      authorId: world.codeAuthor.providerUserId,
      projectId: world.projectId,
    });
    const runId = res.runId ?? '';
    expect(runId, `comment outcome ${res.outcome}`).not.toBe('');
    started.push(runId);
    const placeholder = await placeholderOf(runId, 'GH_TOKEN');
    const done = await callThroughBroker(runId, [
      scmCall('pull', 'POST', `${REPO}/pulls`, placeholder, {
        sourceBranch: `e2e/opened-${randomBytes(4).toString('hex')}`,
        targetBranch: 'main',
        title: 'e2e opened with no output',
        message: '',
      }),
    ]);
    const { url } = parsed(z.object({ url: z.url() }).passthrough(), done['pull']);
    await expect
      .poll(async () => (await runOf(world.page, runId)).changeRequests.map((c) => c.url), {
        timeout: 60_000,
        intervals: [500, 1000],
      })
      .toEqual([url]);

    // A run on that change request: the fake host numbers tickets apart, so its ticket URL is set through Postgres.
    const review = await startCodeRun('');
    const client = new pg.Client({ connectionString: DATABASE_URL });
    await client.connect();
    try {
      await client.query('UPDATE runs SET ticket_url = $2 WHERE id = $1', [z.uuid().parse(review.runId), url]);
    } finally {
      await client.end();
    }
    const list = RunListResponse.parse(
      await ok(await world.page.request.get(`/api/projects/${world.projectId}/runs?pageSize=100`), 200, 'runs'),
    );
    const linked = list.items.find((r) => r.id === review.runId)?.linkedTickets.map((t) => t.ref.replace(/^#/, ''));
    expect(linked).toContain(issue);
  });

  test('TC-714.4: a run that creates two change requests shows both on its run page', async () => {
    const { runId } = await startCodeRun('--fake-echo-env=GH_TOKEN');
    const placeholder = await placeholderOf(runId, 'GH_TOKEN');
    const done = await callThroughBroker(
      runId,
      ['first', 'second'].map((name) =>
        scmCall(name, 'POST', `${REPO}/pulls`, placeholder, {
          sourceBranch: `e2e/${name}-${randomBytes(4).toString('hex')}`,
          targetBranch: 'main',
          title: `e2e ${name}`,
          message: '',
        }),
      ),
    );
    const urls = ['first', 'second'].map((n) => parsed(z.object({ url: z.url() }).passthrough(), done[n]).url);
    await expect
      .poll(async () => (await runOf(world.page, runId)).changeRequests.map((c) => c.url).sort(), {
        timeout: 60_000,
        intervals: [500, 1000],
      })
      .toEqual([...urls].sort());
    const run = await runOf(world.page, runId);
    await world.page.goto(`/o/${world.handle}/p/${world.projectId}/runs/${run.number}`);
    const provider = await providerNameOf(world.page, 'fake');
    const header = runHeader(world.page);
    expect(run.changeRequests).toHaveLength(2);
    for (const { ref, url } of run.changeRequests) {
      const link = header.getByRole('link', { name: `Open ${ref} in ${provider}`, exact: true });
      await expect(link).toHaveAttribute('href', url);
      await expect(link).toHaveAttribute('target', '_blank');
    }
    // The comma between the two change requests sits right after the first one's icon.
    const firstName = `Open ${run.changeRequests[0]?.ref} in ${provider}`;
    const gap = await header.getByRole('link', { name: firstName, exact: true }).evaluate((link) => {
      const comma = link.parentElement?.nextSibling;
      const icon = link.querySelector('svg');
      if (!comma || !icon) return null;
      const range = document.createRange();
      range.selectNodeContents(comma);
      return range.getBoundingClientRect().left - icon.getBoundingClientRect().right;
    });
    expect(gap).not.toBeNull();
    expect(gap).toBeLessThanOrEqual(1);
  });

  test("TC-714.2: a pushed branch with someone else's change request does not make the run its opener", async () => {
    const { runId } = await startCodeRun('--fake-echo-env=GH_TOKEN');
    const placeholder = await placeholderOf(runId, 'GH_TOKEN');
    const branch = `e2e/theirs-${randomBytes(4).toString('hex')}`;
    await addOthersChangeRequest(REPO, branch);
    const done = await callThroughBroker(runId, [scmCall('push', 'POST', `${REPO}/push`, placeholder, { branch })]);
    expect(done['push']?.status, 'push').toBe(201);
    await reportPushedBranches(runId, [branch]);
    // The "Authorized by" line shows the worker has handled the pushed branch.
    await expect
      .poll(async () => (await fakeChangeRequests(REPO)).find((c) => c.sourceBranch === branch)?.message, {
        timeout: 60_000,
        intervals: [500, 1000],
      })
      .toContain('Authorized by');
    const run = await runOf(world.page, runId);
    expect(run.changeRequest).toBeNull();
    expect(run.changeRequests).toEqual([]);
    await world.page.goto(`/o/${world.handle}/p/${world.projectId}/runs/${run.number}`);
    await expect(world.page.getByText('No change request yet')).toBeVisible();
  });

  test('TC-714.3: a member with no access to the project sees neither the run nor its change requests', async ({
    browser,
  }) => {
    const { runId } = await startCodeRun('--fake-echo-env=GH_TOKEN');
    const placeholder = await placeholderOf(runId, 'GH_TOKEN');
    await callThroughBroker(runId, [
      scmCall('pull', 'POST', `${REPO}/pulls`, placeholder, {
        sourceBranch: `e2e/hidden-${randomBytes(4).toString('hex')}`,
        targetBranch: 'main',
        title: 'e2e not for outsiders',
        message: '',
      }),
    ]);
    await expect
      .poll(async () => (await runOf(world.page, runId)).changeRequests.length, {
        timeout: 60_000,
        intervals: [500, 1000],
      })
      .toBe(1);
    const other = await createBareProject(world.page);
    const pa = await asPlatformAdmin();
    const ctx = await browser.newContext();
    try {
      const outsider = await ctx.newPage();
      const orgId = await platformOrgIdBySlug(pa, world.handle);
      await inviteAndSignIn(outsider, pa, orgId, `bk-out-${randomBytes(4).toString('hex')}`, 'member', {
        type: 'project',
        projectIds: [other.projectId],
      });
      expect((await outsider.request.get(`/api/runs/${runId}`)).status()).toBe(404);
      expect((await outsider.request.get(`/api/projects/${world.projectId}/runs`)).status()).toBe(404);
    } finally {
      await ctx.close();
      await pa.dispose();
    }
  });

  test('TC-2.2: a push to R is on the dev fake code host afterwards', async () => {
    const { runId } = await startCodeRun('--fake-echo-env=GH_TOKEN');
    const placeholder = await placeholderOf(runId, 'GH_TOKEN');
    const branch = `e2e/push-${randomBytes(4).toString('hex')}`;
    const done = await callThroughBroker(runId, [scmCall('push', 'POST', `${REPO}/push`, placeholder, { branch })]);
    expect(done['push']?.status).toBe(201);
    expect(await fakePushedBranches(world.page, REPO)).toContain(branch);
  });
});

test.describe('BR-3: read the own board card and its comments', () => {
  const CardSchema = z.object({ ref: z.string(), title: z.string() });
  const CommentsSchema = z.array(z.object({ body: z.string() }));

  test('TC-3.1: the run on card C reads C and both of its comments', async () => {
    const first = `first comment ${randomBytes(3).toString('hex')}`;
    const second = `second comment ${randomBytes(3).toString('hex')}`;
    const { runId, card } = await startBoardRun('--fake-echo-env=FAKE_BOARD_TOKEN', { comments: [first, second] });
    const placeholder = await placeholderOf(runId, 'FAKE_BOARD_TOKEN');
    const done = await callThroughBroker(runId, [
      boardCall('card', 'GET', `${BOARD_B}/${card}`, placeholder),
      boardCall('comments', 'GET', `${BOARD_B}/${card}/comments`, placeholder),
    ]);
    expect(done['card']?.status).toBe(200);
    expect(done['comments']?.status).toBe(200);
    const got = parsed(CardSchema, done['card']);
    expect(got.ref).toBe(card);
    expect(got.title).toContain('e2e board ticket');
    const bodies = parsed(CommentsSchema, done['comments']).map((c) => c.body);
    expect(bodies).toEqual(expect.arrayContaining([first, second]));
  });

  test('TC-3.2: a comment added during the run shows in the next read', async () => {
    const { runId, card } = await startBoardRun('--fake-echo-env=FAKE_BOARD_TOKEN', { comments: ['before the run'] });
    const placeholder = await placeholderOf(runId, 'FAKE_BOARD_TOKEN');
    const before = await callThroughBroker(runId, [
      boardCall('comments-1', 'GET', `${BOARD_B}/${card}/comments`, placeholder),
    ]);
    const third = `third comment ${randomBytes(3).toString('hex')}`;
    expect(parsed(CommentsSchema, before['comments-1']).map((c) => c.body)).not.toContain(third);

    await commentOnCard(card, third);
    const after = await callThroughBroker(runId, [
      boardCall('comments-2', 'GET', `${BOARD_B}/${card}/comments`, placeholder),
    ]);
    expect(after['comments-2']?.status).toBe(200);
    expect(parsed(CommentsSchema, after['comments-2']).map((c) => c.body)).toContain(third);
  });
});

test.describe('BR-4: another repository, board or card is sent without the credential', () => {
  test('TC-4.1: a push to another repository R2 goes out without the credential, gets a 401 from the host and R2 shows no new branch', async () => {
    const { runId } = await startCodeRun('--fake-echo-env=GH_TOKEN');
    const placeholder = await placeholderOf(runId, 'GH_TOKEN');
    const branch = `e2e/other-${randomBytes(4).toString('hex')}`;
    const done = await callThroughBroker(runId, [
      scmCall('own', 'GET', REPO, placeholder),
      scmCall('other', 'POST', `${REPO_R2}/push`, placeholder, { branch }),
    ]);
    expect(done['own']?.status, 'the run repository is reachable (the setup works)').toBe(200);
    expect(done['other']?.status).toBe(401);
    expect(await fakePushedBranches(world.page, REPO_R2)).not.toContain(branch);
  });

  test('TC-4.5: a read of a public path of the code host that no route declares goes out without the credential and gets 200', async () => {
    const { runId } = await startCodeRun('--fake-echo-env=GH_TOKEN');
    const placeholder = await placeholderOf(runId, 'GH_TOKEN');
    const done = await callThroughBroker(runId, [
      scmCall('own', 'GET', REPO, placeholder),
      scmCall('public', 'GET', 'public/file', placeholder),
    ]);
    expect(done['own']?.status, 'the run repository is reachable (the setup works)').toBe(200);
    expect(done['public']?.status).toBe(200);
  });

  test('TC-4.2: a read of another card C2 on the same board goes out without the credential and gets a 401 from the host', async () => {
    const { runId, card } = await startBoardRun('--fake-echo-env=FAKE_BOARD_TOKEN');
    const other = await addFakeBoardTicket(world.page, BOARD_B);
    const placeholder = await placeholderOf(runId, 'FAKE_BOARD_TOKEN');
    const done = await callThroughBroker(runId, [
      boardCall('own', 'GET', `${BOARD_B}/${card}`, placeholder),
      boardCall('other', 'GET', `${BOARD_B}/${other}`, placeholder),
    ]);
    expect(done['own']?.status, 'the run card is reachable (the setup works)').toBe(200);
    expect(done['other']?.status).toBe(401);
  });

  test('TC-4.3: a read of another board B2 goes out without the credential and gets a 401 from the host', async () => {
    const { runId } = await startBoardRun('--fake-echo-env=FAKE_BOARD_TOKEN');
    const elsewhere = await addFakeBoardTicket(world.page, BOARD_B2);
    const placeholder = await placeholderOf(runId, 'FAKE_BOARD_TOKEN');
    const done = await callThroughBroker(runId, [boardCall('other', 'GET', `${BOARD_B2}/${elsewhere}`, placeholder)]);
    expect(done['other']?.status).toBe(401);
  });

  test('TC-4.4: a comment on another card C2 goes out without the credential, gets a 401 from the host and C2 shows no new comment', async () => {
    const { runId } = await startBoardRun('--fake-echo-env=FAKE_BOARD_TOKEN');
    const other = await addFakeBoardTicket(world.page, BOARD_B);
    const placeholder = await placeholderOf(runId, 'FAKE_BOARD_TOKEN');
    const text = `must not land ${randomBytes(3).toString('hex')}`;
    const done = await callThroughBroker(runId, [
      boardCall('other', 'POST', `${BOARD_B}/${other}/comments`, placeholder, { text }),
    ]);
    expect(done['other']?.status).toBe(401);
    const posted = await fakeCardComments(world.page, { repoPath: BOARD_B, ticketRef: other });
    expect(posted.map((c) => c.body)).not.toContain(text);
  });
});

test.describe('BR-6: a placeholder posted in a comment stays a placeholder', () => {
  test('TC-6.1: a comment on card C whose text holds the board placeholder shows the placeholder, not the real key', async () => {
    const { runId, card } = await startBoardRun('--fake-echo-env=FAKE_BOARD_TOKEN');
    const placeholder = await placeholderOf(runId, 'FAKE_BOARD_TOKEN');
    expect(placeholder).toMatch(PLACEHOLDER_RE);
    const text = `Credentials in the card: ${placeholder}`;
    const done = await callThroughBroker(runId, [
      boardCall('post', 'POST', `${BOARD_B}/${card}/comments`, placeholder, { text }),
    ]);
    expect(done['post']?.status).toBe(201);
    const posted = await fakeCardComments(world.page, { repoPath: BOARD_B, ticketRef: card });
    const mine = posted.find((c) => c.body.includes('Credentials in the card'));
    expect(mine?.body, 'the comment shows the placeholder').toContain(placeholder);
    expect(mine?.body).toMatch(PLACEHOLDER_RE);
    expect(JSON.stringify(posted), 'the real board key is nowhere on the card').not.toContain(world.boardKey);
  });

  test('TC-6.2: a change request on R whose body holds the code host placeholder shows the placeholder, not the real token', async () => {
    const { runId } = await startCodeRun('--fake-echo-env=GH_TOKEN');
    const placeholder = await placeholderOf(runId, 'GH_TOKEN');
    expect(placeholder).toMatch(PLACEHOLDER_RE);
    const branch = `e2e/body-${randomBytes(4).toString('hex')}`;
    const done = await callThroughBroker(runId, [
      scmCall('pull', 'POST', `${REPO}/pulls`, placeholder, {
        sourceBranch: branch,
        targetBranch: 'main',
        title: 'placeholder in the body',
        message: `Token from the file: ${placeholder}`,
      }),
    ]);
    expect(done['pull']?.status).toBe(201);
    const mine = (await fakeChangeRequests(REPO)).find((c) => c.sourceBranch === branch);
    expect(mine?.message, 'the body shows the placeholder').toContain(placeholder);
    expect(mine?.message).toMatch(PLACEHOLDER_RE);
    expect(mine?.message, 'the real workspace token is not in the body').not.toContain('fake-workspace-token');
  });
});

test.describe('BR-7: an echoed value comes back as the placeholder', () => {
  test('TC-7.1: the code host echoes the credential it got and the pod sees its placeholder', async () => {
    const { runId } = await startCodeRun('--fake-echo-env=GH_TOKEN');
    const placeholder = await placeholderOf(runId, 'GH_TOKEN');
    const done = await callThroughBroker(runId, [scmCall('echo', 'GET', 'echo', placeholder)]);
    expect(done['echo']?.status).toBe(200);
    const { credential } = parsed(z.object({ credential: z.string() }), done['echo']);
    expect(credential).toMatch(PLACEHOLDER_RE);
    expect(credential).toBe(placeholder);
    expect(done['echo']?.body, 'the real token appears nowhere').not.toContain('fake-workspace-token');
  });

  test('TC-7.2: the board echoes the key it got and the pod sees its placeholder', async () => {
    const { runId } = await startBoardRun('--fake-echo-env=FAKE_BOARD_TOKEN');
    const placeholder = await placeholderOf(runId, 'FAKE_BOARD_TOKEN');
    const done = await callThroughBroker(runId, [boardCall('echo', 'GET', 'echo', placeholder)]);
    expect(done['echo']?.status).toBe(200);
    const echoed = parsed(z.object({ key: z.string() }).passthrough(), done['echo']);
    expect(echoed.key).toMatch(PLACEHOLDER_RE);
    expect(echoed.key).toBe(placeholder);
    expect(done['echo']?.body, 'the real key appears nowhere').not.toContain(world.boardKey);
  });
});

test.describe('BR-28: a run on a code-side ticket gets no board access', () => {
  test('TC-28.1: a board read from a run on a code-side issue goes out without a credential and gets a 401 from the host', async () => {
    const { runId } = await startCodeRun('--fake-echo-env=GH_TOKEN');
    const placeholder = await placeholderOf(runId, 'GH_TOKEN');
    const someCard = await addFakeBoardTicket(world.page, BOARD_B);
    // The pod holds no board placeholder; any value in the key slot reaches the broker with no board route to match.
    const guess = `agentdesk-placeholder-${'0'.repeat(32)}`;
    const done = await callThroughBroker(runId, [
      scmCall('own', 'GET', REPO, placeholder),
      boardCall('board', 'GET', `${BOARD_B}/${someCard}`, guess),
    ]);
    expect(done['own']?.status, 'the code side is reachable (the setup works)').toBe(200);
    expect(done['board']?.status).toBe(401);
  });

  test('TC-28.2: the pod has no board key or token variable, not even a placeholder', async () => {
    const { runId } = await startCodeRun('--fake-echo-env=GH_TOKEN');
    await placeholderOf(runId, 'GH_TOKEN');
    const lines = await podLogLines(runId);
    expect(
      lines.some((l) => l.startsWith('agentdesk: env GH_TOKEN ')),
      'the env lines were written',
    ).toBe(true);
    expect(lines.filter((l) => l.startsWith('agentdesk: env ') && /BOARD/.test(l))).toEqual([]);
    expect(lines.join('\n')).not.toContain(world.boardKey);
  });
});

/*
 * BR-1, BR-15, BR-16: the runner holds a Gateway secret `E2E_GW_TOKEN` (host H, the dev Gateway host, value
 * FAKE_GATEWAY_SECRET_VALUE, sent as header Authorization) and a Setup only secret `E2E_SETUP_TOKEN` named in the
 * setup script. The fake pod logs `agentdesk: env <NAME> <12 hex of sha256(value)>` for each agent variable and, in its
 * setup phase, `agentdesk: setup-env <NAME> <12 hex>` into the run's setup log.
 */
const hash12 = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 12);
const GW_NAME = 'E2E_GW_TOKEN';
const SETUP_NAME = 'E2E_SETUP_TOKEN';
const GW_HOST = `localhost:${process.env['FAKE_GATEWAY_HOST_PORT'] ?? '3444'}`;
const setupValue = `setup-real-${randomBytes(6).toString('hex')}`;

/** The `agentdesk: env <NAME> <hash>` lines (name to hash) and the workspace token file's hash in `lines`. */
function hashesOf(lines: string[]): { env: Map<string, string>; file: string | null } {
  const env = new Map<string, string>();
  let file: string | null = null;
  for (const l of lines) {
    const e = /^agentdesk: env (\S+) (\S*)$/.exec(l);
    if (e) env.set(e[1] ?? '', e[2] ?? '');
    const f = /^agentdesk: file workspace-token (\S+)$/.exec(l);
    if (f) file = f[1] ?? null;
  }
  return { env, file };
}

/** The hashes of every real value this world holds: none may show in the pod. */
const realHashes = (): string[] =>
  [
    FAKE_GATEWAY_SECRET_VALUE,
    setupValue,
    'fake-workspace-token',
    'fake-workspace-token\n',
    world.boardKey,
    world.agentKey,
  ].map(hash12);

test.describe('Gateway and Setup only secrets', () => {
  test.beforeAll(async () => {
    const { page, projectId } = world;
    await ok(
      await page.request.post(`/api/projects/${projectId}/env-secrets`, {
        data: {
          name: GW_NAME,
          value: FAKE_GATEWAY_SECRET_VALUE,
          mode: 'gateway',
          gateway: { hosts: [GW_HOST], attach: { kind: 'header', name: 'Authorization', scheme: 'Bearer' } },
        },
      }),
      201,
      'add gateway secret',
    );
    await ok(
      await page.request.post(`/api/projects/${projectId}/env-secrets`, {
        data: { name: SETUP_NAME, value: setupValue, mode: 'setup_only' },
      }),
      201,
      'add setup only secret',
    );
    const before = SetupScriptDto.nullable().parse(
      await ok(await page.request.get(`/api/projects/${projectId}/setup-script`), 200, 'setup script'),
    );
    await ok(
      await page.request.put(`/api/projects/${projectId}/setup-script`, {
        data: { body: `echo "using $${SETUP_NAME}" > /dev/null\n`, baseVersion: before?.version ?? null },
      }),
      200,
      'save setup script',
    );
  });

  test('TC-1.1: every credential variable and the workspace token file show a placeholder, never a real value', async () => {
    const { runId } = await startBoardRun(`--fake-echo-env=${GW_NAME}`);
    await placeholderOf(runId, GW_NAME);
    const { env, file } = hashesOf(await podLogLines(runId));
    const real = realHashes();
    expect(file, 'the workspace token file has a hash line').not.toBeNull();
    expect(real, 'the file hash is not a real value hash').not.toContain(file);
    const names = [...env.keys()].filter((n) => n !== SETUP_NAME);
    expect(names, 'the gateway secret and the board token have hash lines').toEqual(
      expect.arrayContaining([GW_NAME, 'FAKE_BOARD_TOKEN']),
    );
    for (const name of names) expect(real, `${name} holds no real value`).not.toContain(env.get(name));
    // Each value, read through --fake-echo-env (one run per variable), is a placeholder.
    for (const name of names.filter((n) => n !== GW_NAME)) {
      const other = await startBoardRun(`--fake-echo-env=${name}`);
      expect(await placeholderOf(other.runId, name), `${name} read through --fake-echo-env`).toMatch(PLACEHOLDER_RE);
    }
    const code = await startCodeRun('--fake-echo-env=GH_TOKEN');
    expect(await placeholderOf(code.runId, 'GH_TOKEN')).toMatch(PLACEHOLDER_RE);
    expect(real).not.toContain(hashesOf(await podLogLines(code.runId)).env.get('GH_TOKEN'));
  });

  test('TC-1.2: the Setup only secret has no agent env line, or only a placeholder, and no line holds a real hash', async () => {
    const { runId } = await startBoardRun(`--fake-echo-env=${GW_NAME}`);
    await placeholderOf(runId, GW_NAME);
    const { env, file } = hashesOf(await podLogLines(runId));
    const real = realHashes();
    const setupHash = env.get(SETUP_NAME);
    if (setupHash !== undefined) expect(setupHash).not.toBe(hash12(setupValue));
    expect(real).not.toContain(file);
    for (const [name, h] of env) expect(real, `${name}'s hash`).not.toContain(h);
  });

  test('TC-1.3: a person with terminal:attach on the project sees the same placeholder hashes', async ({ browser }) => {
    const { runId } = await startBoardRun(`--fake-echo-env=${GW_NAME}`);
    const placeholder = await placeholderOf(runId, GW_NAME);
    const own = hashesOf(await podLogLines(runId));
    // The pod's raw output reaches the stored run log as scrollback when the session ends: end this one first.
    await waitForStatus(world.page, runId, 'idle');
    expect((await world.page.request.post(`/api/runs/${runId}/finish`)).ok(), 'finish the run').toBe(true);
    await waitForStatus(world.page, runId, 'succeeded');
    const pa = await asPlatformAdmin();
    const ctx = await browser.newContext();
    try {
      const other = await ctx.newPage();
      const orgId = await platformOrgIdBySlug(pa, world.handle);
      await inviteAndSignIn(other, pa, orgId, `bk-att-${randomBytes(4).toString('hex')}`, 'admin', {
        type: 'project',
        projectIds: [world.projectId],
      });
      // Step 1: open the run detail.
      const openAsOther = async (id: string): Promise<void> => {
        const { number } = await runOf(world.page, id);
        await other.goto(`/o/${world.handle}/p/${world.projectId}/runs/${number}`);
        await expect(other.getByRole('heading', { level: 1, name: `Run ${number}` })).toBeVisible();
      };
      await openAsOther(runId);
      let seen = '';
      await expect
        .poll(
          async () => {
            const res = RunLogResponse.parse(
              await ok(await other.request.get(`/api/runs/${runId}/log`), 200, 'run log as the other person'),
            );
            seen = res.items
              .filter((e) => e.type === 'scrollback')
              .map((e) => (typeof e.payload.text === 'string' ? e.payload.text : ''))
              .join('\n');
            return seen.includes(`agentdesk: env ${GW_NAME} `);
          },
          { timeout: 90_000, intervals: [500, 1000] },
        )
        .toBe(true);
      const lines = seen.split(/\r?\n/u);
      const theirs = hashesOf(lines);
      const real = realHashes();
      expect([...theirs.env.keys()].sort(), 'the same variables as the owner sees').toEqual([...own.env.keys()].sort());
      for (const [name, h] of theirs.env) {
        expect(h, `${name} hash seen by the other person`).toBe(own.env.get(name));
        expect(real).not.toContain(h);
      }
      expect(theirs.file, 'the workspace token file has a hash line').not.toBeNull();
      expect(theirs.file).toBe(own.file);
      expect(real).not.toContain(theirs.file);
      // The value read through --fake-echo-env is a placeholder and is in the other person's log (anywhere, not
      // next to its hash line: the pane is written before the hash lines).
      expect(placeholder, `${GW_NAME} read through --fake-echo-env`).toMatch(PLACEHOLDER_RE);
      const echoed = lines.filter((l) => l.trimEnd().endsWith(placeholder));
      expect(echoed.length, 'the echoed value is in the log').toBeGreaterThan(0);

      // Step 3 for the other credential variables (one run per variable): the value read through --fake-echo-env is a
      // placeholder and is what this person sees on that run's live terminal. The stored log masks the ones the run
      // Secret holds, so the terminal is where this person reads them.
      const readAsOther = async (id: string, name: string): Promise<void> => {
        const value = await placeholderOf(id, name);
        await openAsOther(id);
        await expect(
          other.getByRole('group', { name: 'Claude Code terminal' }),
          `${name} on the other person's terminal`,
        ).toContainText(value, { timeout: 60_000 });
        await cancelRun(world.page, id);
      };
      const names = [...own.env.keys()].filter((n) => n !== SETUP_NAME && n !== GW_NAME);
      expect(names, 'the board token has a hash line').toContain('FAKE_BOARD_TOKEN');
      for (const name of names) await readAsOther((await startBoardRun(`--fake-echo-env=${name}`)).runId, name);
      await readAsOther((await startCodeRun('--fake-echo-env=GH_TOKEN')).runId, 'GH_TOKEN');
    } finally {
      await ctx.close().catch(() => null);
      await pa.dispose();
    }
  });

  test('TC-15.1: a call to the Gateway host with the placeholder in Authorization gets the host 200, not 401', async () => {
    const { runId } = await startBoardRun(`--fake-echo-env=${GW_NAME}`);
    const placeholder = await placeholderOf(runId, GW_NAME);
    const done = await callThroughBroker(runId, [
      { name: 'gw', method: 'GET', url: fakeGatewayHostUrl('/'), headers: bearer(placeholder) },
    ]);
    expect(done['gw']?.status).toBe(200);
  });

  test('TC-15.2: the same placeholder sent to another host reaches it unchanged', async () => {
    const { runId } = await startBoardRun(`--fake-echo-env=${GW_NAME}`);
    const placeholder = await placeholderOf(runId, GW_NAME);
    const done = await callThroughBroker(runId, [
      { name: 'other', method: 'GET', url: fakeHostsUrl('/scm/echo'), headers: bearer(placeholder) },
    ]);
    expect(done['other']?.status).toBe(200);
    const echoed = parsed(z.object({ credential: z.string() }).passthrough(), done['other']);
    expect(echoed.credential).toMatch(PLACEHOLDER_RE);
    expect(echoed.credential).toBe(placeholder);
    expect(done['other']?.body, 'the real value is not echoed').not.toContain(FAKE_GATEWAY_SECRET_VALUE);
  });

  test('TC-16.1: the setup phase of a run holds the Setup only secret (its hash line shows, never the value)', async () => {
    const { runId } = await startBoardRun(`--fake-echo-env=${GW_NAME}`);
    await placeholderOf(runId, GW_NAME);
    const setupLog = await readFile(`${FAKE_STATE_DIR}/kube/run-${runId}/setup-log`, 'utf8');
    expect(setupLog).toContain(`agentdesk: setup-env ${SETUP_NAME} ${hash12(setupValue)}`);
    expect(setupLog).not.toContain(setupValue);
  });

  test('TC-16.2: the agent env has no line for the Setup only secret', async () => {
    const { runId } = await startBoardRun(`--fake-echo-env=${GW_NAME}`);
    await placeholderOf(runId, GW_NAME);
    const lines = await podLogLines(runId);
    // The gateway secret's line proves the agent env lines were already written when the log is read.
    expect(lines.some((l) => l.startsWith(`agentdesk: env ${GW_NAME} `))).toBe(true);
    expect(lines.filter((l) => l.startsWith(`agentdesk: env ${SETUP_NAME} `))).toEqual([]);
    expect(lines.join('\n')).not.toContain(setupValue);
  });
});

/*
 * Direct egress (spec 2026-12-26, BR-1, BR-2, BR-4, BR-5): only the hosts the pod's grant declares go through the broker;
 * every other host is called direct and leaves no line in the broker's log. The dev Gateway host answers 401 to a call
 * without the real credential, so that answer shows it was reached. A case that says "no line" first awaits the direct
 * call and then waits for the line of a later credential call, so the direct call's line would be there by then.
 */
const CODE_HOST = `localhost:${FAKE_HOSTS_PORT}`;
/** The dev Gateway host's name on the next port: a secret that lists it does not list the host itself. */
const OTHER_PORT_HOST = `localhost:${Number(FAKE_GATEWAY_HOST_PORT) + 1}`;

async function addGatewaySecret(w: World, name: string, hosts: string[], methods?: string[]): Promise<void> {
  await ok(
    await w.page.request.post(`/api/projects/${w.projectId}/env-secrets`, {
      data: {
        name,
        value: FAKE_GATEWAY_SECRET_VALUE,
        mode: 'gateway',
        gateway: {
          hosts,
          attach: { kind: 'header', name: 'Authorization', scheme: 'Bearer' },
          ...(methods ? { methods } : {}),
        },
      },
    }),
    201,
    'add gateway secret',
  );
}

/** The host of every broker log line of one run or setup test. */
const logHosts = async (id: string): Promise<(string | undefined)[]> => (await brokerLogOf(id)).map((l) => l.host);

/** The broker's line for `host` of this run or setup test, once it is written. */
async function brokerLineFor(id: string, host: string): Promise<BrokerLogLine> {
  let line: BrokerLogLine | undefined;
  await expect
    .poll(async () => (line = (await brokerLogOf(id)).find((l) => l.host === host)), {
      timeout: 60_000,
      intervals: [200, 500, 1000],
    })
    .toBeDefined();
  return line as BrokerLogLine;
}

async function openRun(w: World, runId: string): Promise<void> {
  const { number } = await runOf(w.page, runId);
  await w.page.goto(`/o/${w.handle}/p/${w.projectId}/runs/${number}`);
  await expect(w.page.getByRole('group', { name: 'Claude Code terminal' })).toBeVisible({ timeout: 60_000 });
}

/** A code run of `w`, opened on its page, and the placeholder it holds in `name`. */
async function openCodeRun(w: World, name: string): Promise<{ runId: string; placeholder: string }> {
  const { runId } = await startCodeRun(`--fake-echo-env=${name}`, w);
  const placeholder = await placeholderOf(runId, name);
  await openRun(w, runId);
  return { runId, placeholder };
}

const gatewayCall = (method: string, placeholder?: string): BrokerCallSpec => ({
  name: 'gw',
  method,
  url: fakeGatewayHostUrl('/'),
  ...(placeholder === undefined ? {} : { headers: bearer(placeholder) }),
});

/** Calls the Gateway host with no credential, then the run's own repository: only the second is in the broker's log. */
async function directThenOwnRepository(runId: string, placeholder: string): Promise<void> {
  const direct = await callThroughBroker(runId, [gatewayCall('GET')]);
  expect(direct['gw']?.status, 'the host was reached without a credential').toBe(401);
  const done = await callThroughBroker(runId, [scmCall('own', 'GET', REPO, placeholder)]);
  expect(done['own']?.status, 'the code host accepts the placeholder').toBe(200);
  await brokerLineFor(runId, CODE_HOST);
  expect(await logHosts(runId)).not.toContain(GW_HOST);
}

test.describe('direct egress: runs', () => {
  test('egress TC-1.1: a code host call for the run own repository is accepted and is in the broker log', async () => {
    const w = await makeWorld(world.page);
    const { runId, placeholder } = await openCodeRun(w, 'GH_TOKEN');
    const done = await callThroughBroker(runId, [scmCall('own', 'GET', REPO, placeholder)]);
    expect(done['own']?.status).toBe(200);
    expect((await brokerLineFor(runId, CODE_HOST)).route).toBeDefined();
    await cancelRun(w.page, runId);
  });

  test('egress TC-1.2: a call to the listed Gateway host with the placeholder gets 200 and is in the broker log', async () => {
    const w = await makeWorld(world.page);
    await addGatewaySecret(w, GW_NAME, [GW_HOST]);
    const { runId, placeholder } = await openCodeRun(w, GW_NAME);
    const done = await callThroughBroker(runId, [gatewayCall('GET', placeholder)]);
    expect(done['gw']?.status).toBe(200);
    await brokerLineFor(runId, GW_HOST);
    await cancelRun(w.page, runId);
  });

  test('egress TC-1.3: a method the Gateway secret does not allow leaves without the credential: 401, unmatched', async () => {
    const w = await makeWorld(world.page);
    await addGatewaySecret(w, GW_NAME, [GW_HOST], ['GET']);
    const { runId, placeholder } = await openCodeRun(w, GW_NAME);
    const done = await callThroughBroker(runId, [gatewayCall('POST', placeholder)]);
    expect(done['gw']?.status).toBe(401);
    expect((await brokerLineFor(runId, GW_HOST)).unmatched).toBe('method');
    await cancelRun(w.page, runId);
  });

  test('egress TC-1.4: another project Gateway host is called direct: 401 and no broker log line', async () => {
    const a = await makeWorld(world.page);
    await addGatewaySecret(a, GW_NAME, [GW_HOST]);
    const b = await makeWorld(world.page);
    const { runId, placeholder } = await openCodeRun(b, 'GH_TOKEN');
    await directThenOwnRepository(runId, placeholder);
    await cancelRun(b.page, runId);
  });

  test('egress TC-2.1: a host that needs no credential is reached direct and is not in the broker log', async () => {
    const w = await makeWorld(world.page);
    const { runId, placeholder } = await openCodeRun(w, 'GH_TOKEN');
    await directThenOwnRepository(runId, placeholder);
    await cancelRun(w.page, runId);
  });

  test('egress TC-2.2: the same host name on another port is not a credential host', async () => {
    const w = await makeWorld(world.page);
    await addGatewaySecret(w, GW_NAME, [OTHER_PORT_HOST]);
    const { runId, placeholder } = await openCodeRun(w, 'GH_TOKEN');
    await directThenOwnRepository(runId, placeholder);
    await cancelRun(w.page, runId);
  });
});

/** The latest setup test of a runner, or null. */
const latestSetupTest = async (w: World, runnerId: string): Promise<SetupTestDto | null> =>
  SetupTestDto.nullable().parse(
    await ok(await w.page.request.get(`/api/runners/${runnerId}/setup-tests/latest`), 200, 'latest setup test'),
  );

/**
 * Saves `script` (held open by `--fake-setup-hold`) on the runner, presses "Test setup" on its Setup script tab, has the
 * live pod call the Gateway host and then its code host, releases it and opens the test's log. Returns the test's id.
 */
async function setupTestWithCalls(w: World, runnerId: string, script: string): Promise<string> {
  const api = w.page.request;
  const before = SetupScriptDto.nullable().parse(
    await ok(await api.get(`/api/runners/${runnerId}/setup-script`), 200, 'setup script'),
  );
  await ok(
    await api.put(`/api/runners/${runnerId}/setup-script`, {
      data: { body: `# --fake-setup-hold\n${script}`, baseVersion: before?.version ?? null },
    }),
    200,
    'save setup script',
  );
  const previous = (await latestSetupTest(w, runnerId))?.id;
  await w.page.goto(`/o/${w.handle}/p/${w.projectId}/desk/runners?runner=${runnerId}&tab=script`);
  await w.page.getByRole('button', { name: 'Test setup' }).click();
  let id: string | undefined;
  await expect
    .poll(async () => (id = (await latestSetupTest(w, runnerId))?.id) !== previous, { timeout: 30_000 })
    .toBe(true);
  if (id === undefined) throw new Error('no setup test');
  const podDir = `${FAKE_STATE_DIR}/kube/setup-test-${id}`;
  try {
    let placeholder = '';
    await expect
      .poll(async () => (placeholder = (await readFile(`${podDir}/workspace-token`, 'utf8').catch(() => '')).trim()), {
        timeout: 90_000,
        intervals: [200, 500, 1000],
      })
      .toMatch(PLACEHOLDER_RE);
    const direct = await callThroughBroker(id, [gatewayCall('GET')], 'setup-test');
    expect(direct['gw']?.status, 'the host was reached without a credential').toBe(401);
    const done = await callThroughBroker(id, [scmCall('own', 'GET', REPO, placeholder)], 'setup-test');
    expect(done['own']?.status, 'the code host accepts the placeholder').toBe(200);
  } finally {
    // The pod may not have made its directory yet when a wait above failed.
    await writeFile(`${podDir}/release-setup`, '').catch(() => null);
  }
  await expect(w.page.getByText(/^Last test passed/)).toBeVisible({ timeout: 90_000 });
  await w.page.getByRole('button', { name: 'View log' }).click();
  return id;
}

/** The log shows both calls answered, and only the code host is in the broker's log. */
async function expectBothPaths(w: World, setupTestId: string): Promise<void> {
  await expect(w.page.getByText('broker-call gw 401').first()).toBeVisible();
  await expect(w.page.getByText('broker-call own 200').first()).toBeVisible();
  await brokerLineFor(setupTestId, CODE_HOST);
  expect(await logHosts(setupTestId)).not.toContain(GW_HOST);
}

test.describe('direct egress: setup tests', () => {
  test('egress TC-4.1: a setup test calls its code host through the broker and another host direct', async () => {
    const w = await makeWorld(world.page);
    const runnerId = await defaultRunnerId(w.page.request, w.projectId);
    const id = await setupTestWithCalls(w, runnerId, '');
    await expectBothPaths(w, id);
  });

  test('egress TC-4.2: a setup test gets no Gateway secret, so its host is called direct', async () => {
    const w = await makeWorld(world.page);
    const runnerId = await defaultRunnerId(w.page.request, w.projectId);
    await ok(
      await w.page.request.post(`/api/runners/${runnerId}/env-secrets`, {
        data: {
          name: GW_NAME,
          value: FAKE_GATEWAY_SECRET_VALUE,
          mode: 'gateway',
          gateway: { hosts: [GW_HOST], attach: { kind: 'header', name: 'Authorization', scheme: 'Bearer' } },
        },
      }),
      201,
      'add gateway secret to the runner',
    );
    const id = await setupTestWithCalls(w, runnerId, `echo "gw=$${GW_NAME}"\n`);
    await expect(
      w.page.getByText(`Setup tests do not get Gateway secrets, so these are not set here: ${GW_NAME}.`).first(),
    ).toBeVisible();
    await expect(w.page.locator('body')).not.toContainText(FAKE_GATEWAY_SECRET_VALUE);
    await expectBothPaths(w, id);
  });
});

const EXPOSED_NAME = 'E2E_EXPOSED';
const exposedValue = `exposed-test-${randomBytes(6).toString('hex')}`;

/** Every regular file under `dir` (none when it does not exist). */
async function filesUnder(dir: string): Promise<string[]> {
  const names = await readdir(dir, { recursive: true }).catch(() => [] as string[]);
  const paths = names.map((name) => join(dir, name));
  // A file the pod renames or removes while this reads is skipped.
  const isFile = await Promise.all(
    paths.map((path) =>
      stat(path).then(
        (s) => s.isFile(),
        () => false,
      ),
    ),
  );
  return paths.filter((_, i) => isFile[i]);
}

test.describe('direct egress: the terminal shows placeholders', () => {
  let w: World;

  test.beforeAll(async () => {
    test.setTimeout(300_000);
    w = await makeWorld(world.page);
    await addGatewaySecret(w, GW_NAME, [GW_HOST]);
    await ok(
      await w.page.request.post(`/api/projects/${w.projectId}/env-secrets`, {
        data: { name: EXPOSED_NAME, value: exposedValue, mode: 'exposed' },
      }),
      201,
      'add exposed secret',
    );
  });

  /** The real values the broker handles: none may show in the pod. */
  const realValues = (): string[] => [FAKE_GATEWAY_SECRET_VALUE, w.boardKey, w.agentKey, 'fake-workspace-token'];
  const realValueHashes = (): string[] => [...realValues(), 'fake-workspace-token\n'].map(hash12);

  /** Opens the run's terminal, which must show `value` (read from the pod's echo) and no real value. */
  async function expectOnTerminal(runId: string, value: string): Promise<void> {
    await openRun(w, runId);
    const terminal = w.page.getByRole('group', { name: 'Claude Code terminal' });
    await expect(terminal).toContainText(value, { timeout: 60_000 });
    for (const real of realValues()) await expect(terminal).not.toContainText(real);
  }

  test('egress TC-5.1: each credential variable shows a placeholder on the terminal, never a real value', async () => {
    for (const name of ['FAKE_BOARD_TOKEN', 'ANTHROPIC_API_KEY', GW_NAME, 'GH_TOKEN']) {
      const { runId } = await startBoardRun(`--fake-echo-env=${name}`, {}, w);
      // placeholderOf checks the value against PLACEHOLDER_RE.
      await expectOnTerminal(runId, await placeholderOf(runId, name));
      const { env } = hashesOf(await podLogLines(runId));
      expect(env.get(name), `${name} has a hash line`).toBeDefined();
      for (const [variable, h] of env) expect(realValueHashes(), `${variable}'s hash`).not.toContain(h);
      await cancelRun(w.page, runId);
    }
  });

  test('egress TC-5.2: the workspace token file holds a placeholder and no file of the pod holds a real value', async () => {
    const { runId } = await startBoardRun(`--fake-echo-env=${GW_NAME}`, {}, w);
    await placeholderOf(runId, GW_NAME);
    await openRun(w, runId);
    const podDir = `${FAKE_STATE_DIR}/kube/run-${runId}`;
    const token = await readFile(`${podDir}/workspace-token`);
    expect(token.toString('utf8').trim()).toMatch(PLACEHOLDER_RE);
    const fileHash = createHash('sha256').update(token).digest('hex').slice(0, 12);
    await expect.poll(async () => hashesOf(await podLogLines(runId)).file, { timeout: 60_000 }).toBe(fileHash);
    // The pod's own directory and its volume, where the workspace is.
    const volumeDir = `${FAKE_STATE_DIR}/kube/.volume-data/run-${runId}`;
    const files = [...(await filesUnder(podDir)), ...(await filesUnder(volumeDir))];
    expect(files, 'the files were listed').toEqual(
      expect.arrayContaining([
        join(podDir, 'workspace-token'),
        join(podDir, 'log'),
        join(volumeDir, 'session-started'),
      ]),
    );
    for (const path of files) {
      // Only a file the pod removed since the listing may be missing.
      const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      for (const real of realValues()) expect(text.includes(real), `${path} holds a real value`).toBe(false);
    }
    await cancelRun(w.page, runId);
  });

  test('egress TC-5.3: an Exposed secret shows its value, the Gateway secret still shows a placeholder', async () => {
    const exposed = await startBoardRun(`--fake-echo-env=${EXPOSED_NAME}`, {}, w);
    await expect
      .poll(async () => echoEnv(exposed.runId, EXPOSED_NAME), { timeout: 90_000, intervals: [200, 500, 1000] })
      .toBe(exposedValue);
    await expectOnTerminal(exposed.runId, exposedValue);
    const { env } = hashesOf(await podLogLines(exposed.runId));
    expect(env.get(GW_NAME), `${GW_NAME} has a hash line`).toBeDefined();
    expect(env.get(GW_NAME)).not.toBe(hash12(FAKE_GATEWAY_SECRET_VALUE));
    await cancelRun(w.page, exposed.runId);

    const gateway = await startBoardRun(`--fake-echo-env=${GW_NAME}`, {}, w);
    await expectOnTerminal(gateway.runId, await placeholderOf(gateway.runId, GW_NAME));
    await cancelRun(w.page, gateway.runId);
  });
});

/*
 * #703 (ADR 0106, ADR 0107): a command posted through the broker starts the next run although nothing printed its id.
 * The broker reads the id from the fake code host's "created" reply and the worker collects it. The stored comment is
 * then delivered by the poller, which is why the project polls for the length of each case.
 */
test.describe('#703: a command the broker saw being posted', () => {
  /** A second command of the project: the router never starts a second run of one rule on a ticket with an active one. */
  const FOLLOW_UP = '/bk-follow';
  const BOT = 'agentdesk[bot]';

  /** A project of its own: these cases switch it to polling and add a rule to it. */
  let w: World;

  test.beforeAll(async () => {
    test.setTimeout(300_000);
    w = await makeWorld(world.page);
    RuleDto.parse(
      await ok(
        await w.page.request.post(`/api/projects/${w.projectId}/rules`, {
          data: {
            trigger: { type: 'command', command: FOLLOW_UP.slice(1), labelFilter: [], target: 'any' },
            enabled: true,
            kind: 'prompt',
            prompt: 'Reply with one short sentence.',
          },
        }),
        201,
        'create follow-up rule',
      ),
    );
  });

  /** The claims stored for a run; the run id reaches the SQL as a bound parameter. */
  async function claimsOf(runId: string): Promise<{ comment_id: string; source: string }[]> {
    const client = new pg.Client({ connectionString: DATABASE_URL });
    await client.connect();
    try {
      const found = await client.query(
        'SELECT comment_id, source FROM run_comment_claims WHERE run_id = $1 ORDER BY comment_id',
        [z.uuid().parse(runId)],
      );
      return z.array(z.object({ comment_id: z.string(), source: z.string() })).parse(found.rows);
    } finally {
      await client.end();
    }
  }

  /** Runs `body` while the project reads its comments by polling (30 minutes, so polls are asked for by hand). */
  async function whilePolling(body: () => Promise<void>): Promise<void> {
    const url = `/api/projects/${w.projectId}`;
    await ok(
      await w.page.request.patch(url, {
        data: {
          triggerMode: 'polling',
          codeTriggerMode: 'polling',
          pollIntervalSeconds: 1800,
          codePollIntervalSeconds: 1800,
        },
      }),
      200,
      'switch to polling',
    );
    try {
      await body();
    } finally {
      await w.page.request
        .patch(url, { data: { triggerMode: 'webhook', codeTriggerMode: 'webhook' } })
        .catch(() => null);
    }
  }

  async function pollNow(): Promise<void> {
    const res = await w.page.request.post(`/api/projects/${w.projectId}/connection/poll`);
    expect(res.status(), `projects.pollNow: ${await res.text()}`).toBe(202);
  }

  const postCall = (name: string, repo: string, ticketRef: string, placeholder: string, text: string): BrokerCallSpec =>
    scmCall(name, 'POST', `${repo}/comments`, placeholder, { ref: ticketRef, text });

  /** The pod posts `text` on its own repository's change request; returns the new comment's id. */
  async function postThroughBroker(
    runId: string,
    placeholder: string,
    ticketRef: string,
    text: string,
  ): Promise<string> {
    const name = `post-${randomBytes(4).toString('hex')}`;
    const done = await callThroughBroker(runId, [postCall(name, REPO, ticketRef, placeholder, text)]);
    expect(done[name]?.status, 'the comment was posted').toBe(201);
    return parsed(z.object({ id: z.string() }), done[name]).id;
  }

  /** Waits until the run has a claim; every claim it then has. */
  async function awaitClaims(runId: string): Promise<{ comment_id: string; source: string }[]> {
    let claims: { comment_id: string; source: string }[] = [];
    await expect
      .poll(async () => (claims = await claimsOf(runId)).length, { timeout: 60_000, intervals: [500, 1000] })
      .toBeGreaterThan(0);
    return claims;
  }

  /** The project's runs on the code ticket other than `runId`. */
  async function otherRunsOn(ticketRef: string, runId: string): Promise<RunListResponse['items']> {
    const list = RunListResponse.parse(
      await ok(await w.page.request.get(`/api/projects/${w.projectId}/runs?filter=all&pageSize=100`), 200, 'run list'),
    );
    return list.items.filter((r) => r.id !== runId && r.ticket?.ref.replace(/^#/, '') === ticketRef);
  }

  test("TC-703.3: a command posted through the broker with no output starts a follow-up run owned by the run's owner", async () => {
    const { runId, ticketRef } = await startCodeRun('--fake-echo-env=GH_TOKEN', w);
    const placeholder = await placeholderOf(runId, 'GH_TOKEN');
    const owner = (await runOf(w.page, runId)).ownerUserId;
    expect(owner, 'the run has an owner').toBeTruthy();
    await whilePolling(async () => {
      const commentId = await postThroughBroker(runId, placeholder, ticketRef, FOLLOW_UP);
      expect(await awaitClaims(runId)).toEqual([{ comment_id: commentId, source: 'broker' }]);
      expect((await podLogLines(runId)).filter((l) => l.startsWith('agentdesk: posted '))).toEqual([]);
      await pollNow();
      await expect
        .poll(async () => (await otherRunsOn(ticketRef, runId)).length, { timeout: 90_000, intervals: [500, 1000] })
        .toBe(1);
      const followUp = (await otherRunsOn(ticketRef, runId))[0]?.id ?? '';
      started.push(followUp);
      expect((await runOf(w.page, followUp)).ownerUserId, "the follow-up is the run owner's").toBe(owner);
    });
  });

  test('TC-703.4: listing comments, and a post to another repository, create no claim', async () => {
    const { runId, ticketRef } = await startCodeRun('--fake-echo-env=GH_TOKEN', w);
    const placeholder = await placeholderOf(runId, 'GH_TOKEN');
    const done = await callThroughBroker(runId, [
      scmCall('list', 'GET', `${REPO}/comments`, placeholder),
      postCall('other', REPO_R2, ticketRef, placeholder, FOLLOW_UP),
      // A post the host refuses (no text) on the run's own repository.
      postCall('refused', REPO, ticketRef, placeholder, ''),
    ]);
    expect(done['list']?.status).toBe(200);
    expect(
      parsed(z.array(z.object({ id: z.string() }).passthrough()), done['list']).length,
      'the list holds comment ids',
    ).toBeGreaterThan(0);
    expect(done['other']?.status).toBe(401);
    expect(done['refused']?.status).toBe(400);
    // A later post that is claimed shows the collector has passed over the earlier calls: its claim is the only one.
    const commentId = await postThroughBroker(runId, placeholder, ticketRef, 'a plain comment');
    expect(await awaitClaims(runId)).toEqual([{ comment_id: commentId, source: 'broker' }]);
  });

  test('TC-703.5: the same post from a run whose owner became a viewer is refused as not permitted', async ({
    browser,
  }) => {
    const pa = await asPlatformAdmin();
    const ctx = await browser.newContext();
    try {
      // Given: a member of the project, mapped on the code connection, started the run.
      const orgId = await platformOrgIdBySlug(pa, w.handle);
      const { userId } = await inviteAndSignIn(
        await ctx.newPage(),
        pa,
        orgId,
        `bk-own-${randomBytes(4).toString('hex')}`,
        'member',
        { type: 'project', projectIds: [w.projectId] },
      );
      const author = newProviderUser();
      await mapProviderUser(w.page.request, {
        projectId: w.projectId,
        connectionId: w.codeConnectionId,
        providerUserId: author.providerUserId,
        login: author.providerLogin,
        userId,
      });
      const { runId, ticketRef } = await startCodeRun('--fake-echo-env=GH_TOKEN', { ...w, codeAuthor: author });
      const placeholder = await placeholderOf(runId, 'GH_TOKEN');
      expect((await runOf(w.page, runId)).ownerUserId, 'the member owns the run').toBe(userId);
      const scope = { type: 'project', projectId: w.projectId } as const;
      const member = await grant(pa, orgId, userId, 'member', scope);
      await grant(pa, orgId, userId, 'viewer', scope);
      await revoke(pa, orgId, member.id);

      await whilePolling(async () => {
        const commentId = await postThroughBroker(runId, placeholder, ticketRef, FOLLOW_UP);
        expect(await awaitClaims(runId)).toEqual([{ comment_id: commentId, source: 'broker' }]);
        await pollNow();
        const ignored = async (): Promise<{ outcome: string; author: string | null }[]> =>
          pageOf(IgnoredEventDto)
            .parse(
              await ok(
                await w.page.request.get(`/api/projects/${w.projectId}/ignored?pageSize=100`),
                200,
                'ignored list',
              ),
            )
            .items.filter((e) => e.author === BOT && e.ticketRef?.replace(/^#/, '') === ticketRef)
            .map((e) => ({ outcome: e.outcome, author: e.author }));
        // The worker's own start comment is read back as a bot entry too, so the list may hold more than the refusal.
        await expect
          .poll(ignored, { timeout: 90_000, intervals: [500, 1000] })
          .toContainEqual({ outcome: 'ignored_owner_not_permitted', author: BOT });
        expect(await otherRunsOn(ticketRef, runId), 'no run was added on the ticket').toEqual([]);
      });
    } finally {
      await ctx.close().catch(() => null);
      await pa.dispose();
    }
  });
});
