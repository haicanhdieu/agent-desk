import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { AccessDto, AgentDto, RuleDto, RunnerDto, pageOf, type RunnerNetworkAccess } from '@agentdesk/contracts';
import {
  AMPLE_LIMITS,
  API,
  FAKE_GATEWAY_SECRET_VALUE,
  FAKE_STATE_DIR,
  REPO,
  addBrokerCalls,
  addFakeBoardTicket,
  addFakeTicket,
  asPlatformAdmin,
  brokerCalls,
  cancelRun,
  createBareProject,
  createOrg,
  createProjectWith,
  createRunner,
  defaultRunnerId,
  echoEnv,
  fakeCardComments,
  fakeChangeRequests,
  fakeGatewayHostUrl,
  fakeHostsUrl,
  fakePushedBranches,
  inviteAndSignIn,
  mapProviderUser,
  newProviderUser,
  ok,
  platformOrgIdBySlug,
  postFakeComment,
  projectFor,
  runHeader,
  runOf,
  seedProjectLimits,
  setRunnerNetworkById,
  setRunnerSize,
  setRunnerSizeById,
  waitForSideRegistration,
  waitForStatus,
  type BrokerCallResult,
  type BrokerCallSpec,
  type InviteScope,
  type PodKind,
  type RoleKey,
} from './helpers';
import { auditUrl } from './project-admin';

/*
 * Local end-to-end for run network access (spec 2026-12-27, ## E2E requirements). A None or Limited fake pod calls out
 * through the real gateway code (run by the fake cluster), where `*.e2e.test` names reach the dev fake hosts; the calls
 * are `--fake-broker-calls` requests whose answers are in the pod log, and the run page shows the blocked sites.
 *
 * One project: code on `fake` (dev/demo), board on `fake-board` (dev/demo-2). A case saves the setting it needs on the
 * default runner before it starts its run (a run keeps the setting it started with) and cancels its run afterwards.
 */
test.describe.configure({ timeout: 300_000, mode: 'serial' });

const TRIGGER = '/na-run';
const BOARD = 'dev/demo-2';
const SMALL = { cpuMillicores: 500, memoryMiB: 1024 };
const GW_NAME = 'E2E_GW_TOKEN';
const GW_HOST = `localhost:${process.env['FAKE_GATEWAY_HOST_PORT'] ?? '3444'}`;

const NONE: RunnerNetworkAccess = { level: 'none', allowedRules: [], allowPackageManagers: false };
const FULL: RunnerNetworkAccess = { level: 'full', allowedRules: [], allowPackageManagers: true };
const limited = (allowedRules: string[], allowPackageManagers = false): RunnerNetworkAccess => ({
  level: 'limited',
  allowedRules,
  allowPackageManagers,
});

const e2eUrl = (host: string, path = '/') => `https://${host}.e2e.test${path}`;
const REGISTRY = 'https://registry.npmjs.org/'; // only ever called where it is blocked
const blockedText = (host: string) => `Network access blocked: ${host}`;

interface Person {
  handle: string;
  ctx: BrowserContext;
  page: Page;
}

interface World {
  page: Page;
  handle: string;
  orgId: string;
  projectId: string;
  runnerId: string;
  codeAuthor: { providerUserId: string; providerLogin: string };
  boardAuthor: { providerUserId: string; providerLogin: string };
  adminA: Person;
  adminB: Person;
}

let world: World;
const contexts: BrowserContext[] = [];
const started: string[] = [];

async function person(
  browser: Browser,
  orgId: string,
  prefix: string,
  role: RoleKey,
  scope: InviteScope,
): Promise<Person> {
  const ctx = await browser.newContext();
  contexts.push(ctx);
  const page = await ctx.newPage();
  const handle = `${prefix}-${randomBytes(4).toString('hex')}`;
  const pa = await asPlatformAdmin();
  try {
    await inviteAndSignIn(page, pa, orgId, handle, role, scope);
  } finally {
    await pa.dispose();
  }
  return { handle, ctx, page };
}

const inProject = (projectId: string): InviteScope => ({ type: 'project', projectIds: [projectId] });

test.beforeAll(async ({ browser, request }) => {
  test.setTimeout(600_000);
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`scripts/runner-stack.sh up\``).toBe(true);
  const ctx = await browser.newContext();
  contexts.push(ctx);
  const page = await ctx.newPage();
  const { handle } = await projectFor(page);
  const { projectId, code, board } = await createProjectWith(page, {
    connect: { method: 'app', account: 100_000 + Math.floor(Math.random() * 800_000) },
    repo: REPO,
    board: { path: BOARD, fields: { apiKey: `fake-secret-na${randomBytes(4).toString('hex')}` } },
    triggerMode: 'webhook',
    codeTriggerMode: 'webhook',
  });
  await waitForSideRegistration(page, projectId, 'board', 'registered');
  const api = page.request;
  const pa = await asPlatformAdmin();
  let orgId: string;
  try {
    orgId = await platformOrgIdBySlug(pa, handle);
    await seedProjectLimits(api, orgId, projectId, AMPLE_LIMITS);
  } finally {
    await pa.dispose();
  }
  await setRunnerSize(api, projectId, SMALL);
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
  for (const [connectionId, author] of [
    [code.id, codeAuthor],
    [board.id, boardAuthor],
  ] as const) {
    await mapProviderUser(api, {
      projectId,
      connectionId,
      providerUserId: author.providerUserId,
      login: author.providerLogin,
      userId,
    });
  }
  world = {
    page,
    handle,
    orgId,
    projectId,
    runnerId: await defaultRunnerId(api, projectId),
    codeAuthor,
    boardAuthor,
    adminA: await person(browser, orgId, 'na-adma', 'admin', inProject(projectId)),
    adminB: await person(browser, orgId, 'na-admb', 'admin', inProject(projectId)),
  };
});

test.afterEach(async () => {
  if (world === undefined) return;
  for (const runId of started.splice(0)) await cancelRun(world.page, runId).catch(() => null);
});

test.afterAll(async () => {
  for (const ctx of contexts.splice(0)) await ctx.close().catch(() => null);
});

const setNetwork = (access: RunnerNetworkAccess, runnerId = world.runnerId) =>
  setRunnerNetworkById(world.page.request, runnerId, access);

async function startOn(side: 'code' | 'board', flags: string): Promise<{ runId: string; ticketRef: string }> {
  const { page, projectId } = world;
  const ticketRef = side === 'code' ? String(await addFakeTicket(page, 'pr')) : await addFakeBoardTicket(page, BOARD);
  const author = side === 'code' ? world.codeAuthor : world.boardAuthor;
  const res = await postFakeComment(page.request, {
    side,
    repoPath: side === 'code' ? REPO : BOARD,
    ticketRef,
    body: `${TRIGGER} ${flags}`,
    authorHandle: author.providerLogin,
    authorId: author.providerUserId,
    projectId,
  });
  expect(res.runId, `comment outcome ${res.outcome}`).toBeTruthy();
  const runId = res.runId ?? '';
  started.push(runId);
  // The first turn has ended, so the pod is up and reads queued calls.
  await waitForStatus(page, runId, 'idle', 90_000);
  return { runId, ticketRef };
}

/** A run of the default runner after `access` is saved on it. */
async function runWith(access: RunnerNetworkAccess, flags = ''): Promise<string> {
  await setNetwork(access);
  return (await startOn('code', flags)).runId;
}

/** Queues `calls` in the pod, waits for each answer and returns them by call name. */
async function sendCalls(
  id: string,
  calls: BrokerCallSpec[],
  kind: PodKind = 'run',
): Promise<Record<string, BrokerCallResult>> {
  await addBrokerCalls(id, calls, kind);
  const names = calls.map((c) => c.name);
  await expect
    .poll(async () => (await brokerCalls(id, kind)).filter((r) => names.includes(r.name)).length, {
      timeout: 90_000,
      intervals: [200, 500, 1000],
    })
    .toBe(names.length);
  const got = await brokerCalls(id, kind);
  return Object.fromEntries(names.map((n) => [n, got.find((r) => r.name === n) as BrokerCallResult]));
}

/** Queues one GET per URL, waits for its answers and returns them by name. */
async function callFrom(
  id: string,
  urls: Record<string, string>,
  kind: PodKind = 'run',
): Promise<Record<string, BrokerCallResult>> {
  return sendCalls(
    id,
    Object.entries(urls).map(([name, url]) => ({ name, method: 'GET', url })),
    kind,
  );
}

function expectAnswered(result: BrokerCallResult | undefined): void {
  expect(result?.status, result?.body).toBe(200);
  expect(result?.body).not.toContain('Network access blocked');
}

function expectBlockedCall(result: BrokerCallResult | undefined, host: string): void {
  expect(result?.status, result?.body).toBe(403);
  expect(result?.body.trim()).toBe(blockedText(host));
}

const blockedSection = (page: Page): Locator =>
  page.locator('section').filter({ has: page.getByText('Blocked sites', { exact: true }) });

/** Every page of the Blocked sites section, texts as shown. */
async function blockedSitesOf(page: Page): Promise<string[]> {
  const items = page.getByRole('list', { name: 'Blocked sites', exact: true }).getByRole('listitem');
  const pages = page.getByRole('navigation', { name: 'Blocked sites pages' });
  const out = await items.allTextContents();
  if ((await pages.count()) === 0) return out;
  const next = pages.getByRole('button', { name: 'Next' });
  while (await next.isEnabled()) {
    const first = await items.first().textContent();
    await next.click();
    await expect(items.first()).not.toHaveText(first ?? '');
    out.push(...(await items.allTextContents()));
  }
  return out;
}

async function openRunPage(runId: string): Promise<Page> {
  const { number } = await runOf(world.page, runId);
  await world.page.goto(`/o/${world.handle}/p/${world.projectId}/runs/${number}`);
  await expect(runHeader(world.page)).toBeVisible();
  return world.page;
}

/** The run page lists exactly `sites` under "Blocked sites". */
async function expectListed(runId: string, sites: string[]): Promise<void> {
  const page = await openRunPage(runId);
  await expect
    .poll(async () => (await blockedSitesOf(page)).sort(), { timeout: 60_000, intervals: [500, 1000] })
    .toEqual([...sites].sort());
}

/** The gateway blocked nothing (its own log, written before the answer) and the run page has no section. */
async function expectNothingBlocked(runId: string): Promise<void> {
  const log = await readFile(`${FAKE_STATE_DIR}/kube/run-${runId}/gateway-log`, 'utf8').catch(() => '');
  expect(log).toBe('');
  expect((await runOf(world.page, runId)).blockedSiteCount).toBe(0);
  const page = await openRunPage(runId);
  await expect(blockedSection(page)).toHaveCount(0);
}

async function placeholderOf(runId: string, name: string): Promise<string> {
  let seen: string | null = null;
  await expect
    .poll(async () => (seen = await echoEnv(runId, name)), { timeout: 90_000, intervals: [200, 500, 1000] })
    .not.toBeNull();
  return seen ?? '';
}

const bearer = (placeholder: string): Record<string, string> => ({ Authorization: `Bearer ${placeholder}` });

const scmCall = (name: string, method: string, path: string, placeholder: string, body?: unknown): BrokerCallSpec => ({
  name,
  method,
  url: fakeHostsUrl(`/scm/${path}`),
  headers: body === undefined ? bearer(placeholder) : { ...bearer(placeholder), 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

test.describe('BR-14: a None run reaches only what it needs', () => {
  test('TC-14.1: a call to the npm registry fails and "Blocked sites" lists it', async () => {
    const runId = await runWith(NONE);
    const done = await callFrom(runId, { registry: REGISTRY });
    expectBlockedCall(done['registry'], 'registry.npmjs.org');
    await expectListed(runId, ['registry.npmjs.org']);
  });

  test('TC-14.2: a clone and a REST read of a second repository fail and the code host is listed, some paths', async () => {
    const runId = await runWith(NONE, '--fake-echo-env=GH_TOKEN');
    const placeholder = await placeholderOf(runId, 'GH_TOKEN');
    const done = await sendCalls(runId, [
      scmCall('clone', 'GET', 'dev%2Fdemo-2/info/refs', placeholder),
      scmCall('rest', 'GET', 'dev%2Fdemo-2', placeholder),
    ]);
    expectBlockedCall(done['clone'], 'localhost');
    expectBlockedCall(done['rest'], 'localhost');
    await expectListed(runId, ['localhost, some paths']);
  });

  test('TC-14.3: a rule saved at Limited does not apply after the runner is saved at None', async () => {
    await setNetwork(limited(['allowed.e2e.test'], true));
    const runId = await runWith({ level: 'none', allowedRules: ['allowed.e2e.test'], allowPackageManagers: true });
    const done = await callFrom(runId, { allowed: e2eUrl('allowed') });
    expectBlockedCall(done['allowed'], 'allowed.e2e.test');
  });

  test("TC-14.4: a request to the code host's GraphQL API is answered", async () => {
    const runId = await runWith(NONE, '--fake-echo-env=GH_TOKEN');
    const placeholder = await placeholderOf(runId, 'GH_TOKEN');
    const done = await sendCalls(runId, [scmCall('graphql', 'POST', 'graphql', placeholder, { query: '{ viewer }' })]);
    expectAnswered(done['graphql']);
    await expectNothingBlocked(runId);
  });
});

test.describe('BR-15 and BR-16: domain rules', () => {
  test('TC-15.1: a site a rule allows answers and nothing is listed', async () => {
    const runId = await runWith(limited(['allowed.e2e.test']));
    const done = await callFrom(runId, { allowed: e2eUrl('allowed') });
    expectAnswered(done['allowed']);
    expect(done['allowed']?.body).toContain('allowed.e2e.test');
    await expectNothingBlocked(runId);
  });

  test('TC-15.2: another site and a subdomain of the allowed one fail and are listed', async () => {
    const runId = await runWith(limited(['allowed.e2e.test']));
    const done = await callFrom(runId, { other: e2eUrl('other'), sub: e2eUrl('sub.allowed') });
    expectBlockedCall(done['other'], 'other.e2e.test');
    expectBlockedCall(done['sub'], 'sub.allowed.e2e.test');
    await expectListed(runId, ['other.e2e.test', 'sub.allowed.e2e.test']);
  });

  test('TC-16.1: a *. rule reaches subdomains at any depth', async () => {
    const runId = await runWith(limited(['*.wild.e2e.test']));
    const done = await callFrom(runId, { one: e2eUrl('a.wild'), two: e2eUrl('b.a.wild') });
    expectAnswered(done['one']);
    expectAnswered(done['two']);
    await expectNothingBlocked(runId);
  });

  test('TC-16.2: a *. rule reaches neither the domain itself nor a name that only ends the same', async () => {
    const runId = await runWith(limited(['*.wild.e2e.test']));
    const done = await callFrom(runId, { bare: e2eUrl('wild'), near: e2eUrl('xwild') });
    expectBlockedCall(done['bare'], 'wild.e2e.test');
    expectBlockedCall(done['near'], 'xwild.e2e.test');
    await expectListed(runId, ['wild.e2e.test', 'xwild.e2e.test']);
  });
});

const PATH_RULES = ['paths.e2e.test/my-team/*', 'paths.e2e.test/status', 'paths.e2e.test/repos/*/issues'];

test.describe('BR-17: path rules', () => {
  test('TC-17.1: matching paths are answered, the query ignored', async () => {
    const runId = await runWith(limited(PATH_RULES));
    const done = await callFrom(runId, {
      team: e2eUrl('paths', '/my-team/app.git/info/refs?service=x'),
      status: e2eUrl('paths', '/status'),
      issues: e2eUrl('paths', '/repos/one/issues'),
    });
    for (const name of ['team', 'status', 'issues']) expectAnswered(done[name]);
    await expectNothingBlocked(runId);
  });

  test('TC-17.2: other paths fail and the site is listed once, some paths, with no path', async () => {
    const runId = await runWith(limited(PATH_RULES));
    const paths = ['/my-team', '/my-teamx/y', '/status/x', '/Status', '/repos/a/b/issues'];
    const done = await callFrom(runId, Object.fromEntries(paths.map((path, i) => [`p${i}`, e2eUrl('paths', path)])));
    for (const i of paths.keys()) expectBlockedCall(done[`p${i}`], 'paths.e2e.test');
    await expectListed(runId, ['paths.e2e.test, some paths']);
    const section = blockedSection(world.page);
    for (const path of paths) await expect(section).not.toContainText(path);
  });

  test('TC-17.3: on one reused connection the second, unmatched request fails', async () => {
    const runId = await runWith(limited(PATH_RULES));
    const done = await sendCalls(runId, [
      { name: 'first', method: 'GET', url: e2eUrl('paths', '/status'), session: 'one' },
      { name: 'second', method: 'GET', url: e2eUrl('paths', '/secret'), session: 'one' },
    ]);
    expectAnswered(done['first']);
    expectBlockedCall(done['second'], 'paths.e2e.test');
  });
});

test.describe('BR-18 and BR-19: package managers and Full', () => {
  test('TC-18.1: with the box off the npm registry fails and is listed', async () => {
    const runId = await runWith(limited(['allowed.e2e.test']));
    const done = await callFrom(runId, { registry: REGISTRY });
    expectBlockedCall(done['registry'], 'registry.npmjs.org');
    await expectListed(runId, ['registry.npmjs.org']);
  });

  test('TC-18.2: with the box off what a rule names is reachable', async () => {
    const runId = await runWith(limited(['allowed.e2e.test']));
    expectAnswered((await callFrom(runId, { allowed: e2eUrl('allowed') }))['allowed']);
  });

  test('TC-19.1: a Full run reaches a dev fake host on port 3443 outside its grant', async () => {
    const runId = await runWith(FULL);
    const done = await callFrom(runId, { public: fakeHostsUrl('/scm/public/file') });
    expectAnswered(done['public']);
    await expectNothingBlocked(runId);
  });
});

const LEVELS = [
  { id: 'TC-20.1', name: 'None', access: NONE },
  { id: 'TC-20.2', name: 'Limited with no rules', access: limited([]) },
  { id: 'TC-20.3', name: 'Full', access: FULL },
];

test.describe('BR-20: a correctly set up run does its job at every level', () => {
  for (const level of LEVELS) {
    test(`${level.id}: at ${level.name} the run reads its ticket, clones, gets answers, pushes and opens a pull request`, async () => {
      await setNetwork(level.access);

      // A ticket on the ticket source (the board): the card is read and answered there.
      const board = await startOn('board', '--fake-echo-env=FAKE_BOARD_TOKEN');
      const key = await placeholderOf(board.runId, 'FAKE_BOARD_TOKEN');
      const card = (suffix: string): string =>
        fakeHostsUrl(`/board/${BOARD}/${board.ticketRef}${suffix}?key=${encodeURIComponent(key)}`);
      const reply = `e2e reply ${randomBytes(4).toString('hex')}`;
      const onBoard = await sendCalls(board.runId, [
        { name: 'card', method: 'GET', url: card('') },
        {
          name: 'comment',
          method: 'POST',
          url: card('/comments'),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: reply }),
        },
      ]);
      expect(onBoard['card']?.status, onBoard['card']?.body).toBe(200);
      expect(onBoard['comment']?.status, onBoard['comment']?.body).toBe(201);
      expect(
        (await fakeCardComments(world.page, { repoPath: BOARD, ticketRef: board.ticketRef })).map((c) => c.body),
      ).toContain(reply);
      await expectNothingBlocked(board.runId);

      // The repository: clone, push and pull request.
      const { runId } = await startOn('code', '--fake-echo-env=GH_TOKEN');
      const token = await placeholderOf(runId, 'GH_TOKEN');
      const branch = `e2e/net-${randomBytes(4).toString('hex')}`;
      const done = await sendCalls(runId, [
        scmCall('clone', 'GET', REPO, token),
        scmCall('push', 'POST', `${REPO}/push`, token, { branch }),
        scmCall('pull', 'POST', `${REPO}/pulls`, token, {
          sourceBranch: branch,
          targetBranch: 'main',
          title: `e2e ${level.name}`,
          message: '',
        }),
      ]);
      expect(done['clone']?.status, done['clone']?.body).toBe(200);
      expect(done['push']?.status, done['push']?.body).toBe(201);
      expect(done['pull']?.status, done['pull']?.body).toBe(201);
      expect(await fakePushedBranches(world.page, REPO)).toContain(branch);
      expect((await fakeChangeRequests(REPO)).map((c) => c.sourceBranch)).toContain(branch);
      await expect
        .poll(async () => (await runOf(world.page, runId)).changeRequest, { timeout: 60_000, intervals: [500, 1000] })
        .not.toBeNull();
      const cr = (await runOf(world.page, runId)).changeRequest;
      if (cr === null) throw new Error('the run has no change request');
      await expectNothingBlocked(runId);
      await expect(world.page.locator(`a[href="${cr.url}"]`).first()).toBeVisible();
    });
  }
});

const RunnerList = pageOf(RunnerDto);

/** The default runner holds a Gateway secret for the dev Gateway host until `drop` is called. */
async function addGatewaySecret(runnerId: string): Promise<() => Promise<unknown>> {
  await ok(
    await world.page.request.post(`/api/runners/${runnerId}/env-secrets`, {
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
  return () => world.page.request.delete(`/api/runners/${runnerId}/env-secrets/${GW_NAME}`);
}

test.describe('BR-21: the sites of a Gateway secret', () => {
  for (const c of [
    { id: 'TC-21.1', name: 'None', access: NONE },
    { id: 'TC-21.2', name: 'Limited with no rules', access: limited([]) },
  ]) {
    test(`${c.id}: at ${c.name} the run reaches the Gateway secret's site and it is not listed`, async () => {
      const drop = await addGatewaySecret(world.runnerId);
      try {
        const runId = await runWith(c.access, `--fake-echo-env=${GW_NAME}`);
        const placeholder = await placeholderOf(runId, GW_NAME);
        const done = await sendCalls(runId, [
          { name: 'gw', method: 'GET', url: fakeGatewayHostUrl('/'), headers: bearer(placeholder) },
        ]);
        expectAnswered(done['gw']);
        await expectNothingBlocked(runId);
      } finally {
        await drop();
      }
    });
  }

  test("TC-21.4: a run on another None runner does not reach runner A's Gateway secret site", async () => {
    const api = world.page.request;
    const runnerB = await createRunner(
      api,
      world.projectId,
      { name: `na-b-${randomBytes(3).toString('hex')}` },
      { network: NONE },
    );
    await setRunnerSizeById(api, runnerB.id, SMALL);
    await setNetwork(NONE);
    const drop = await addGatewaySecret(world.runnerId);
    const makeDefault = async (id: string): Promise<void> => {
      await ok(await api.post(`/api/runners/${id}/default`), 200, `default runner ${id}`);
    };
    try {
      await makeDefault(runnerB.id);
      const { runId } = await startOn('code', '');
      const done = await callFrom(runId, { gw: fakeGatewayHostUrl('/') });
      expectBlockedCall(done['gw'], 'localhost');
    } finally {
      await makeDefault(world.runnerId);
      await drop();
      await api.delete(`/api/runners/${runnerB.id}`);
    }
    const left = RunnerList.parse(await ok(await api.get(`/api/projects/${world.projectId}/runners`), 200, 'runners'));
    expect(left.items.find((r) => r.isDefault)?.id).toBe(world.runnerId);
  });
});

test.describe('BR-23, BR-27 and BR-46: what a blocked call says', () => {
  const fronted = (host: string): BrokerCallSpec[] => [
    { name: 'fronted', method: 'GET', url: e2eUrl('allowed'), headers: { Host: `${host}.e2e.test` } },
  ];
  const refusal = (host: string) =>
    `Network access blocked: ${host}.e2e.test (this connection is for allowed.e2e.test)`;

  test('TC-23.1: a Host that is not allowed is refused with 421 and is the site listed', async () => {
    const runId = await runWith(limited(['allowed.e2e.test']));
    const done = await sendCalls(runId, fronted('other'));
    expect(done['fronted']?.status).toBe(421);
    expect(done['fronted']?.body.trim()).toBe(refusal('other'));
    await expectListed(runId, ['other.e2e.test']);
  });

  test('TC-23.2: a Host that is allowed on its own is refused with 421 and nothing is listed', async () => {
    const runId = await runWith(limited(['allowed.e2e.test', 'second.e2e.test']));
    const done = await sendCalls(runId, fronted('second'));
    expect(done['fronted']?.status).toBe(421);
    expect(done['fronted']?.body.trim()).toBe(refusal('second'));
    await expectNothingBlocked(runId);
  });

  test('TC-27.1: a blocked call ends with an error answer, not a timeout, naming the site', async () => {
    const runId = await runWith(limited([]));
    const done = await callFrom(runId, { other: e2eUrl('other') });
    expectBlockedCall(done['other'], 'other.e2e.test');
  });

  test('TC-27.2: an allowed call shows no blocked message in the run output', async () => {
    const runId = await runWith(limited(['allowed.e2e.test']));
    const done = await callFrom(runId, { allowed: e2eUrl('allowed') });
    expectAnswered(done['allowed']);
    await openRunPage(runId);
    await expect(world.page.getByText('Network access blocked')).toHaveCount(0);
    for (const result of await brokerCalls(runId)) expect(result.body).not.toContain('Network access blocked');
  });

  test('TC-46.2: a path-blocked site is listed with "some paths" after a reload, without the path', async () => {
    const runId = await runWith(limited(['paths.e2e.test/ok']));
    const done = await callFrom(runId, { hidden: e2eUrl('paths', '/hidden-path') });
    expectBlockedCall(done['hidden'], 'paths.e2e.test');
    await expectListed(runId, ['paths.e2e.test, some paths']);
    await world.page.reload();
    await expect(blockedSection(world.page)).toContainText('paths.e2e.test, some paths');
    await expect(blockedSection(world.page)).not.toContainText('hidden-path');
  });

  test('TC-46.3: a wholly blocked site is listed with no mark and no path', async () => {
    const runId = await runWith(NONE);
    const done = await callFrom(runId, { other: e2eUrl('other', '/some/path') });
    expectBlockedCall(done['other'], 'other.e2e.test');
    await expectListed(runId, ['other.e2e.test']);
    await world.page.reload();
    await expect.poll(() => blockedSitesOf(world.page), { timeout: 60_000 }).toEqual(['other.e2e.test']);
    await expect(blockedSection(world.page)).not.toContainText('some');
  });
});

// ---- The setting, its audit entries and who may see and change it ----

const runnersUrl = (projectId = world.projectId): string => `/o/${world.handle}/p/${projectId}/desk/runners`;
const tabUrl = (runnerId: string): string => `${runnersUrl()}?runner=${runnerId}&tab=network`;

const levelButton = (page: Page): Locator => page.getByRole('button', { name: /^Network access/ });
const rulesBox = (page: Page): Locator => page.getByRole('textbox', { name: 'Allowed sites' });
const packagesBox = (page: Page): Locator => page.getByRole('checkbox', { name: 'Allow package managers' });
const saveChanges = (page: Page): Locator => page.getByRole('button', { name: 'Save changes', exact: true });

/** Configure > Runners > the runner > "Network access". */
async function openTab(page: Page, runner: string, projectId = world.projectId): Promise<void> {
  await page.goto(runnersUrl(projectId));
  await page
    .getByRole('navigation', { name: 'Runners list' })
    .getByRole('listitem')
    .filter({ has: page.locator(`b[title=${JSON.stringify(runner)}]`) })
    .getByRole('link')
    .click();
  await page.getByRole('tab', { name: 'Network access', exact: true }).click();
  await expect(levelButton(page)).toBeVisible();
}

async function pickLevel(page: Page, level: 'None' | 'Limited' | 'Full'): Promise<void> {
  await levelButton(page).click();
  await page
    .getByRole('dialog', { name: 'Network access' })
    .getByRole('radio', { name: new RegExp(`^${level}`) })
    .click();
}

async function expectLevel(page: Page, level: 'None' | 'Limited' | 'Full'): Promise<void> {
  await expect(levelButton(page)).toContainText(level);
}

/** Presses "Save changes" and waits for the toast. */
async function save(page: Page): Promise<void> {
  await saveChanges(page).click();
  await expect(page.getByText('Network access saved', { exact: true })).toBeVisible();
}

/** A runner of its own for a case, saved at `access`, so its audit entries are only the case's. */
async function ownRunner(access: RunnerNetworkAccess): Promise<RunnerDto> {
  return createRunner(
    world.page.request,
    world.projectId,
    { name: `na-${randomBytes(3).toString('hex')}` },
    { network: access },
  );
}

const readRunner = async (runnerId: string): Promise<RunnerDto> =>
  RunnerDto.parse(await ok(await world.page.request.get(`/api/runners/${runnerId}`), 200, 'runner'));

const networkOf = ({ networkAccess }: RunnerDto) => networkAccess;

/** The audit rows of `runner`'s network access on the loaded page; with `typed`, only those with old and new values. */
async function auditRows(page: Page, runner: string, typed = true): Promise<Locator> {
  await page.goto(auditUrl({ slug: world.handle }, world.projectId));
  await expect(page.getByRole('heading', { level: 1, name: 'Audit log' })).toBeVisible();
  await expect(page.locator('tbody tr').first()).toBeVisible();
  const rows = page.locator('tbody tr').filter({ hasText: `updated the network access on runner ${runner}` });
  return typed ? rows.filter({ has: page.getByRole('button', { name: /^Show changes/ }) }) : rows;
}

/** The newest audit entry of `runner` made by `who`, its changes opened; returns the changes table. */
async function openEntry(page: Page, who: string, runner: string): Promise<Locator> {
  const rows = await auditRows(page, runner);
  const row = rows.filter({ has: page.locator('td:nth-child(2)', { hasText: who }) }).first();
  await expect(row).toContainText(`${who} updated the network access on runner ${runner}`);
  await expect(row.locator('time')).toBeVisible();
  await row.getByRole('button', { name: /^Show changes/ }).click();
  return page.getByRole('table', { name: 'Changes' });
}

const changeCells = (changes: Locator, field: string): Locator =>
  changes.getByRole('row').filter({ hasText: field }).getByRole('cell');

test.describe('BR-3 and BR-5: the setting is kept, and new runners start Limited', () => {
  test('TC-3.2: saved level, rules and box are the same after a reload', async () => {
    const runner = await ownRunner(limited([], true));
    const page = world.adminA.page;
    await openTab(page, runner.name);
    await rulesBox(page).fill('allowed.e2e.test');
    await packagesBox(page).uncheck();
    await save(page);
    await openTab(page, runner.name);
    await expectLevel(page, 'Limited');
    await expect(rulesBox(page)).toHaveValue('allowed.e2e.test');
    await expect(packagesBox(page)).not.toBeChecked();

    await pickLevel(page, 'None');
    await save(page);
    await openTab(page, runner.name);
    await expectLevel(page, 'None');
  });

  test('TC-5.2: the Default runner of a new project shows Limited with package managers on', async () => {
    const { projectId } = await createBareProject(world.page, { network: 'default' });
    const runners = RunnerList.parse(
      await ok(await world.page.request.get(`/api/projects/${projectId}/runners`), 200, 'runners'),
    );
    const name = runners.items.find((r) => r.isDefault)?.name ?? '';
    await openTab(world.page, name, projectId);
    await expectLevel(world.page, 'Limited');
    await expect(packagesBox(world.page)).toBeChecked();
    await expect(rulesBox(world.page)).toHaveValue('');
  });
});

test.describe('BR-40 and BR-44: the audit log', () => {
  test('TC-40.1: saving None adds an entry with who, when and old and new level', async () => {
    const runner = await ownRunner(limited([], true));
    const page = world.adminA.page;
    await openTab(page, runner.name);
    await pickLevel(page, 'None');
    await save(page);
    const changes = await openEntry(page, world.adminA.handle, runner.name);
    await expect(changeCells(changes, 'Network access')).toHaveText(['Network access', 'Limited', 'None']);
  });

  test('TC-40.2: an added rule and a cleared box show old and new values', async () => {
    const runner = await ownRunner(limited([], true));
    const page = world.adminA.page;
    await openTab(page, runner.name);
    await rulesBox(page).fill('allowed.e2e.test');
    await packagesBox(page).uncheck();
    await save(page);
    const changes = await openEntry(page, world.adminA.handle, runner.name);
    await expect(changeCells(changes, 'Allowed sites')).toHaveText(['Allowed sites', 'None', 'allowed.e2e.test']);
    await expect(changeCells(changes, 'Allow package managers')).toHaveText(['Allow package managers', 'On', 'Off']);
  });

  test('TC-40.3: a save with nothing changed adds no entry', async () => {
    const runner = await ownRunner(limited(['allowed.e2e.test']));
    const page = world.adminA.page;
    const before = await (await auditRows(page, runner.name, false)).count();
    await openTab(page, runner.name);
    // Nothing changed: the control is not available.
    await expect(saveChanges(page)).toBeDisabled();
    await expect(await auditRows(page, runner.name, false)).toHaveCount(before);
  });

  test('TC-44.1: of two admins saving, the last save is shown and both are in the audit log', async () => {
    const runner = await ownRunner(limited([], true));
    const [a, b] = [world.adminA, world.adminB];
    await openTab(a.page, runner.name);
    await openTab(b.page, runner.name);
    await pickLevel(a.page, 'None');
    await save(a.page);
    await pickLevel(b.page, 'Full');
    await save(b.page);
    for (const admin of [a, b]) {
      await openTab(admin.page, runner.name);
      await expectLevel(admin.page, 'Full');
    }
    const rows = await auditRows(a.page, runner.name);
    // The runner was made with its setting saved by the owner; the two admins' entries are the newer ones.
    for (const admin of [a, b]) {
      await expect(rows.filter({ has: a.page.locator('td:nth-child(2)', { hasText: admin.handle }) })).toHaveCount(1);
    }
  });
});

const PUT_FULL = { level: 'full', allowedRules: [], allowPackageManagers: true };
const getRunner = (page: Page, id: string) => page.request.get(`/api/runners/${id}`);
const putFull = (page: Page, id: string) => page.request.put(`/api/runners/${id}/network-access`, { data: PUT_FULL });

test.describe('BR-41 and BR-42: who may see and change the setting', () => {
  for (const c of [
    { id: 'TC-41.3', role: 'member' as const },
    { id: 'TC-41.4', role: 'viewer' as const },
  ]) {
    test(`${c.id}: a ${c.role} gets Forbidden and 403 on reading and changing it`, async ({ browser }) => {
      const runner = await ownRunner(limited(['allowed.e2e.test']));
      const who = await person(browser, world.orgId, `na-${c.role}`, c.role, inProject(world.projectId));
      await who.page.goto(tabUrl(runner.id));
      await expect(who.page.getByRole('heading', { name: "You don't have access" })).toBeVisible();
      await expect(levelButton(who.page)).toHaveCount(0);
      expect((await getRunner(who.page, runner.id)).status()).toBe(403);
      expect((await putFull(who.page, runner.id)).status()).toBe(403);

      const page = world.adminA.page;
      await openTab(page, runner.name);
      await expectLevel(page, 'Limited');
      await expect(rulesBox(page)).toHaveValue('allowed.e2e.test');
      await expect(packagesBox(page)).not.toBeChecked();
    });
  }

  /** `who` gets 404 with no runner data on both routes, and the setting stays as it was. */
  async function expectNotFound(who: Person, runner: RunnerDto): Promise<void> {
    for (const res of [await getRunner(who.page, runner.id), await putFull(who.page, runner.id)]) {
      expect(res.status()).toBe(404);
      expect(await res.text()).not.toContain(runner.name);
    }
    expect(networkOf(await readRunner(runner.id))).toEqual(networkOf(runner));
    const page = world.adminA.page;
    await openTab(page, runner.name);
    await expectLevel(page, 'Limited');
    await expect(rulesBox(page)).toHaveValue('allowed.e2e.test');
  }

  test('TC-42.1: an admin of another project of the org gets 404', async ({ browser }) => {
    const runner = await ownRunner(limited(['allowed.e2e.test']));
    const { projectId } = await createBareProject(world.page);
    const other = await person(browser, world.orgId, 'na-p1adm', 'admin', inProject(projectId));
    await expectNotFound(other, runner);
  });

  test('TC-42.2: an admin of another org gets 404', async ({ browser }) => {
    const runner = await ownRunner(limited(['allowed.e2e.test']));
    const pa = await asPlatformAdmin();
    let orgB: string;
    try {
      const tag = randomBytes(4).toString('hex');
      orgB = (await createOrg(pa, `na org ${tag}`, `na-org-${tag}`)).id;
    } finally {
      await pa.dispose();
    }
    await expectNotFound(await person(browser, orgB, 'na-bdm', 'admin', { type: 'org' }), runner);
  });
});
