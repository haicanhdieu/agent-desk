import { randomBytes } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { z } from 'zod';
import { AccessDto, AgentDto, RuleDto } from '@agentdesk/contracts';
import {
  AMPLE_LIMITS,
  API,
  PLACEHOLDER_RE,
  REPO,
  addBrokerCalls,
  addFakeBoardTicket,
  addFakeTicket,
  asPlatformAdmin,
  brokerCalls,
  cancelRun,
  createProjectWith,
  echoEnv,
  fakeCardComments,
  fakeChangeRequests,
  fakeHostsUrl,
  fakePushedBranches,
  mapProviderUser,
  newProviderUser,
  ok,
  platformOrgIdBySlug,
  podLogLines,
  postFakeComment,
  projectFor,
  reportPushedBranches,
  runOf,
  seedProjectLimits,
  setRunnerSize,
  waitForSideRegistration,
  type BrokerCallResult,
  type BrokerCallSpec,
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
 * runner does), so TC-2.1 appends it to the pod log.
 */
test.describe.configure({ timeout: 300_000, mode: 'serial' });

const TRIGGER = '/bk-run';
const BOARD_B = 'dev/demo-2';
const BOARD_B2 = 'dev/demo-3';
const REPO_R2 = 'dev/demo-2';
const RUNNER = { cpuMillicores: 500, memoryMiB: 1024 };

interface World {
  page: Page;
  handle: string;
  projectId: string;
  codeAuthor: { providerUserId: string; providerLogin: string };
  boardAuthor: { providerUserId: string; providerLogin: string };
  /** The board connection's real key: it must never reach the pod or a comment. */
  boardKey: string;
}

let world: World;
const started: string[] = [];

test.beforeAll(async ({ browser, request }) => {
  test.setTimeout(300_000);
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
  const page = await (await browser.newContext()).newPage();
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
  world = { page, handle, projectId, codeAuthor, boardAuthor, boardKey };
});

test.afterAll(async () => {
  if (world === undefined) return;
  for (const runId of started) await cancelRun(world.page, runId).catch(() => null);
  await world.page
    .context()
    .close()
    .catch(() => null);
});

/**
 * A run started from the code side: the project keeps its tickets on the board, so a code-host issue is no
 * ticket (BR-35); the trigger is a comment on a change request of R (BR-34). Its comment carries `flags`.
 */
async function startCodeRun(flags: string): Promise<{ runId: string; ticketRef: string }> {
  const { page, projectId, codeAuthor } = world;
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
): Promise<{ runId: string; card: string }> {
  const { page, projectId, boardAuthor } = world;
  const card = await addFakeBoardTicket(page, BOARD_B);
  for (const body of cardOpts.comments ?? []) await commentOnCard(card, body);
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
async function commentOnCard(card: string, body: string): Promise<void> {
  await postFakeComment(world.page.request, {
    side: 'board',
    repoPath: BOARD_B,
    ticketRef: card,
    body,
    authorHandle: 'e2e-1',
    authorId: 'fake-user-1',
    projectId: world.projectId,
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
async function callThroughBroker(runId: string, calls: BrokerCallSpec[]): Promise<Record<string, BrokerCallResult>> {
  await addBrokerCalls(runId, calls);
  const names = calls.map((c) => c.name);
  await expect
    .poll(async () => (await brokerCalls(runId)).filter((r) => names.includes(r.name)).length, {
      timeout: 90_000,
      intervals: [200, 500, 1000],
    })
    .toBe(names.length);
  const got = await brokerCalls(runId);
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

    await reportPushedBranches(runId, [branch]);
    await expect
      .poll(async () => (await runOf(world.page, runId)).changeRequest, { timeout: 60_000, intervals: [500, 1000] })
      .not.toBeNull();
    const run = await runOf(world.page, runId);
    await world.page.goto(`/o/${world.handle}/p/${world.projectId}/runs/${run.number}`);
    const cr = run.changeRequest;
    if (cr === null) throw new Error('the run has no change request');
    // The run's own change request: its ref in the "opened" line and its own link, not any text that says "opened".
    await expect(world.page.getByText('opened', { exact: false }).filter({ hasText: cr.ref }).first()).toBeVisible();
    // The side panel also has an "Open in" link, for the trigger pull request, so pick the link by its target.
    await expect(
      world.page
        .getByRole('link', { name: /^Open in / })
        .and(world.page.locator(`a[href="${cr.url}"]`))
        .first(),
    ).toBeVisible();
    expect(cr.url).toMatch(/^https:\/\//);
    await expect(world.page.getByText('No change request yet')).toHaveCount(0);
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
