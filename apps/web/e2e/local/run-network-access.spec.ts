import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import {
  AccessDto,
  AgentDto,
  RuleDto,
  RunnerDto,
  SetupScriptDto,
  SetupTestDto,
  pageOf,
  type NetworkProfile,
  type RunnerNetworkAccess,
  type RunnerSize,
  type UpdateProjectRequest,
} from '@agentdesk/contracts';
import {
  AMPLE_LIMITS,
  API,
  FAKE_GATEWAY_HOST_PORT,
  FAKE_GATEWAY_SECRET_VALUE,
  FAKE_STATE_DIR,
  REPO,
  addBrokerCalls,
  addFakeBoardTicket,
  addFakeTicket,
  asPlatformAdmin,
  brokerCalls,
  brokerCallsFlag,
  cancelRun,
  commentOnNewTicket,
  createBareProject,
  createOrg,
  createProjectWith,
  createRunner,
  defaultRunnerId,
  echoEnv,
  fakeCardComments,
  fakeChangeRequests,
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
  seedOrgLimits,
  seedProjectLimits,
  setRunnerNetworkById,
  setRunnerSize,
  setRunnerSizeById,
  setupTestLogLines,
  signInAndCreateProject,
  touchPodFile,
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
 * Local end-to-end for run network access (spec 2026-12-27, ## E2E requirements) and, in the cases titled "#733", for
 * the network phase profiles (spec 2026-12-28): one setting per profile, "Setup" (the one a tab opens on) and
 * "Agent run".
 * A None or Limited fake pod calls out
 * through the real gateway code (run by the fake cluster), where `*.e2e.test` names reach the dev fake hosts; the calls
 * are `--fake-broker-calls` requests whose answers are in the pod log, and the run page shows the blocked sites.
 *
 * One project: code on `fake` (dev/demo), board on `fake-board` (dev/demo-2). A case saves the setting it needs on the
 * default runner before it starts its run (a run keeps the setting it started with) and cancels its run afterwards.
 *
 * A "held" run has a setup script with `--fake-setup-hold`: calls queued before `releaseSetup` are setup's, calls
 * queued after it are the agent's.
 *
 * The requeue cases (TC-38.6, TC-17.3) and the "Keep session" case (TC-32.3) need the default `RUN_IDLE_END_SECONDS`
 * (unset).
 */
test.describe.configure({ timeout: 300_000, mode: 'serial' });

const TRIGGER = '/na-run';
const BOARD = 'dev/demo-2';
const SMALL = { cpuMillicores: 500, memoryMiB: 1024 };
const GW_NAME = 'E2E_GW_TOKEN';
const GW_HOST = 'gw.e2e.test'; // the fake stack dials it to the dev Gateway host
const GW_URL = `https://${GW_HOST}/`;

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
/** The default runner holds a setup script of the running case. */
let scripted = false;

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
  if (scripted) {
    // A script left behind would hold the next case's run in setup.
    await saveScript(world.runnerId, '');
    scripted = false;
  }
  await deleteCaseRunners();
});

/** The cases share one project, which has a limit of runners, so a case's own runners go when it ends. */
async function deleteCaseRunners(): Promise<void> {
  const api = world.page.request;
  // The first page holds them all: its default size is the runner limit.
  const { items } = RunnerList.parse(
    await ok(await api.get(`/api/projects/${world.projectId}/runners`), 200, 'runners'),
  );
  // A runner whose run is still being cancelled answers 409 and goes after a later case.
  for (const runner of items.filter((r) => r.id !== world.runnerId)) await api.delete(`/api/runners/${runner.id}`);
}

test.afterAll(async () => {
  for (const ctx of contexts.splice(0)) await ctx.close().catch(() => null);
});

const setNetwork = (access: RunnerNetworkAccess, runnerId = world.runnerId) =>
  setRunnerNetworkById(world.page.request, runnerId, access);

/** Comments the command on a new ticket; the run is not waited for. */
async function commentRun(side: 'code' | 'board', flags: string): Promise<{ runId: string; ticketRef: string }> {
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
  return { runId, ticketRef };
}

async function startOn(
  side: 'code' | 'board',
  flags: string,
  until: 'idle' | 'running' | 'done' = 'idle',
): Promise<{ runId: string; ticketRef: string }> {
  const run = await commentRun(side, flags);
  // The pod is up and reads queued calls; at `idle` and `done` the first turn has ended.
  await waitForStatus(world.page, run.runId, until, 90_000);
  return run;
}

/** A run of the default runner after `access` is saved on it. */
async function runWith(access: RunnerNetworkAccess, flags = ''): Promise<string> {
  await setNetwork(access);
  return (await startOn('code', flags)).runId;
}

/** Queues `calls` in the pod, waits up to `within` ms for each answer and returns them by call name. */
async function sendCalls(
  id: string,
  calls: BrokerCallSpec[],
  kind: PodKind = 'run',
  within = 90_000,
): Promise<Record<string, BrokerCallResult>> {
  await addBrokerCalls(id, calls, kind);
  const names = calls.map((c) => c.name);
  await expect
    .poll(async () => (await brokerCalls(id, kind)).filter((r) => names.includes(r.name)).length, {
      timeout: within,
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
  within?: number,
): Promise<Record<string, BrokerCallResult>> {
  return sendCalls(
    id,
    Object.entries(urls).map(([name, url]) => ({ name, method: 'GET', url })),
    kind,
    within,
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

/** Every page of the Blocked sites section, texts as shown. A reload keeps the page shown, so it starts at the first. */
async function blockedSitesOf(page: Page): Promise<string[]> {
  const items = page.getByRole('list', { name: 'Blocked sites', exact: true }).getByRole('listitem');
  const pages = page.getByRole('navigation', { name: 'Blocked sites pages' });
  if ((await pages.count()) === 0) return items.allTextContents();
  const step = async (name: 'Previous' | 'Next'): Promise<boolean> => {
    // Its buttons are disabled while a page loads.
    await expect(pages).toHaveAttribute('aria-busy', 'false');
    const button = pages.getByRole('button', { name });
    if (await button.isDisabled()) return false;
    const first = await items.first().textContent();
    await button.click();
    await expect(items.first()).not.toHaveText(first ?? '');
    return true;
  };
  while (await step('Previous'));
  const out = await items.allTextContents();
  while (await step('Next')) out.push(...(await items.allTextContents()));
  return out;
}

/** Where a run lives: who looks, and in which org and project. */
type RunHome = Pick<World, 'page' | 'handle' | 'projectId'>;

async function openRunPage(runId: string, { page, handle, projectId }: RunHome = world): Promise<Page> {
  const { number } = await runOf(page, runId);
  await page.goto(`/o/${handle}/p/${projectId}/runs/${number}`);
  await expect(runHeader(page)).toBeVisible();
  return page;
}

/** The run page lists exactly `sites` under "Blocked sites". */
async function expectListed(runId: string, sites: string[], home: RunHome = world): Promise<void> {
  const page = await openRunPage(runId, home);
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
    await expectListed(runId, ['registry.npmjs.org, Agent run']);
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
    await expectListed(runId, ['localhost, Agent run (some paths)']);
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
    await expectListed(runId, ['other.e2e.test, Agent run', 'sub.allowed.e2e.test, Agent run']);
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
    await expectListed(runId, ['wild.e2e.test, Agent run', 'xwild.e2e.test, Agent run']);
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
    await expectListed(runId, ['paths.e2e.test, Agent run (some paths)']);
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
    await expectListed(runId, ['registry.npmjs.org, Agent run']);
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

const both = (access: RunnerNetworkAccess): Record<NetworkProfile, RunnerNetworkAccess> => ({
  setup: access,
  agent: access,
});

/** `script`: the runner has a setup script (not held). The mixed pairs are #733 BR-18. */
const LEVELS = [
  { id: 'TC-20.1', name: 'None', profiles: both(NONE), script: false },
  { id: 'TC-20.2', name: 'Limited with no rules', profiles: both(limited([])), script: false },
  { id: 'TC-20.3', name: 'Full', profiles: both(FULL), script: false },
  {
    id: '#733 BR-18: TC-18.1',
    name: 'Setup Full and Agent run None',
    profiles: { setup: FULL, agent: NONE },
    script: true,
  },
  {
    id: '#733 BR-18: TC-18.2',
    name: 'Setup None and Agent run Full',
    profiles: { setup: NONE, agent: FULL },
    script: true,
  },
];

/** The dev fake model API, which the fake stack dials on loopback; the agent's address points at it for BR-20. */
const MODEL_URL = 'https://model.e2e.test';

/** Saves a new API key for the project's agent, at `baseUrl` (null: the provider's own). */
async function setModelAddress(baseUrl: string | null): Promise<void> {
  const api = world.page.request;
  const agent = AgentDto.parse(await ok(await api.get(`/api/projects/${world.projectId}/agent`), 200, 'agent'));
  await ok(
    await api.put(`/api/agents/${agent.id}/credential`, {
      data: { type: 'api_key', value: `sk-ant-e2e-${randomBytes(8).toString('hex')}`, baseUrl },
    }),
    200,
    'set model address',
  );
}

test.describe('BR-20: a correctly set up run does its job at every level', () => {
  test.beforeAll(() => setModelAddress(MODEL_URL));
  test.afterAll(() => setModelAddress(null));

  for (const level of LEVELS) {
    test(`${level.id}: at ${level.name} the run reads its ticket, clones, gets answers, pushes and opens a pull request`, async () => {
      await setProfiles(world.runnerId, level.profiles);
      if (level.script) {
        scripted = true;
        await saveScript(world.runnerId, '# a setup script\n');
      }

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

      // The model API. Its own run: a fake pod echoes one placeholder.
      const model = await startOn('code', '--fake-echo-env=ANTHROPIC_API_KEY');
      const modelKey = await placeholderOf(model.runId, 'ANTHROPIC_API_KEY');
      const answered = await sendCalls(model.runId, [
        {
          name: 'model',
          method: 'POST',
          url: `${MODEL_URL}/v1/messages`,
          headers: { 'content-type': 'application/json', 'x-api-key': modelKey },
          body: '{}',
        },
      ]);
      expect(answered['model']?.status, answered['model']?.body).toBe(200);
      expect(answered['model']?.body).toContain('fake model answer');
      await expectNothingBlocked(model.runId);
    });
  }
});

const RunnerList = pageOf(RunnerDto);

/** The dev Gateway host takes its next `count` connections and never answers them, as a stuck network does. */
async function stallNextGatewayConnections(count = 1): Promise<void> {
  // Every ask has its connection before the first is made: a stall takes the next new one, which a later ask would be.
  const sockets = await Promise.all(
    Array.from(
      { length: count },
      () =>
        new Promise<TLSSocket>((resolve, reject) => {
          const to = { host: 'localhost', port: Number(FAKE_GATEWAY_HOST_PORT), rejectUnauthorized: false };
          const socket = tlsConnect(to, () => resolve(socket));
          socket.once('error', reject);
        }),
    ),
  );
  try {
    for (const socket of sockets) {
      const answer = new Promise<string>((resolve, reject) => {
        socket.once('data', (chunk: Buffer) => resolve(chunk.toString('latin1')));
        socket.once('error', reject);
      });
      socket.write('POST /stall-next-connection HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n');
      expect(await answer).toMatch(/^HTTP\/1\.1 204 /);
    }
  } finally {
    for (const socket of sockets) socket.destroy();
  }
}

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

// Without overlapping attempts the one stuck connection is waited for 10 s and the call is answered 502.
test.describe('#788: one stuck outbound connection does not fail a call', () => {
  test("#788: a call on the gateway's direct route is answered", async () => {
    const runId = await runWith(limited([GW_HOST]));
    await stallNextGatewayConnections();
    const done = await sendCalls(runId, [{ name: 'gw', method: 'GET', url: GW_URL }]);
    // The dev Gateway host's own answer to a call with no token.
    expect(done['gw']?.status, done['gw']?.body).toBe(401);
  });

  test('#788: a call the broker sends on is answered', async () => {
    const drop = await addGatewaySecret(world.runnerId);
    try {
      const runId = await runWith(NONE, `--fake-echo-env=${GW_NAME}`);
      const headers = bearer(await placeholderOf(runId, GW_NAME));
      await stallNextGatewayConnections();
      const done = await sendCalls(runId, [{ name: 'gw', method: 'POST', url: GW_URL, headers, body: '{}' }]);
      expectAnswered(done['gw']);
    } finally {
      await drop();
    }
  });

  test("#788: a POST with a body on the gateway's direct route is answered", async () => {
    const runId = await runWith(limited([GW_HOST]));
    await stallNextGatewayConnections();
    const done = await sendCalls(runId, [{ name: 'gw', method: 'POST', url: GW_URL, body: '{"a":1}' }]);
    // The dev Gateway host's own answer to a call with no token.
    expect(done['gw']?.status, done['gw']?.body).toBe(401);
  });

  /** Sends one call whose three attempts are all left unanswered: one 502, at the 10 s limit and not before. */
  async function expectGivenUp(runId: string, headers: Record<string, string> = {}): Promise<void> {
    await stallNextGatewayConnections(3);
    const sent = Date.now();
    const done = await sendCalls(runId, [{ name: 'gw', method: 'GET', url: GW_URL, headers, waitMs: 30_000 }]);
    const took = Date.now() - sent;
    expect(done['gw']?.status, done['gw']?.body).toBe(502);
    expect(took).toBeGreaterThanOrEqual(10_000);
    expect(took).toBeLessThan(20_000);
  }

  /**
   * Two connections are stalled and the first call's client leaves before the second attempt would start. So one stall
   * is left for the next call, which is then not answered within its 0.8 s: its second attempt starts at 1 s. Had the
   * first call gone on, it would have taken that stall, and the next call would be answered at once.
   */
  async function expectNoAttemptAfterLeaving(runId: string, headers: Record<string, string> = {}): Promise<void> {
    await stallNextGatewayConnections(2);
    const call = { method: 'GET', url: GW_URL, headers };
    const first = await sendCalls(runId, [{ ...call, name: 'left', waitMs: 500 }]);
    expect(first['left']?.status, first['left']?.body).toBe('error');
    await new Promise((done) => setTimeout(done, 2_000));
    const next = await sendCalls(runId, [{ ...call, name: 'next', waitMs: 800 }]);
    expect(next['next']?.status, next['next']?.body).toBe('error');
  }

  test("#788: a client that leaves the gateway's direct route while it connects gets no further attempt", async () => {
    await expectNoAttemptAfterLeaving(await runWith(limited([GW_HOST])));
  });

  test('#788: a client that leaves while the broker connects gets no further attempt', async () => {
    const drop = await addGatewaySecret(world.runnerId);
    try {
      const runId = await runWith(NONE, `--fake-echo-env=${GW_NAME}`);
      await expectNoAttemptAfterLeaving(runId, bearer(await placeholderOf(runId, GW_NAME)));
    } finally {
      await drop();
    }
  });

  test("#788: a call on the gateway's direct route gets a 502 at 10 s when every attempt stays silent", async () => {
    await expectGivenUp(await runWith(limited([GW_HOST])));
  });

  test('#788: a call the broker sends on gets a 502 at 10 s when every attempt stays silent', async () => {
    const drop = await addGatewaySecret(world.runnerId);
    try {
      const runId = await runWith(NONE, `--fake-echo-env=${GW_NAME}`);
      await expectGivenUp(runId, bearer(await placeholderOf(runId, GW_NAME)));
    } finally {
      await drop();
    }
  });
});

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
        const done = await sendCalls(runId, [{ name: 'gw', method: 'GET', url: GW_URL, headers: bearer(placeholder) }]);
        expectAnswered(done['gw']);
        await expectNothingBlocked(runId);
      } finally {
        await drop();
      }
    });
  }

  /**
   * Signal the stack's broker processes, found in /proc by the script they were started with (Linux only; the runner
   * image has no procps). Throws when there is none, so the case never passes against a broker that was not paused.
   */
  const signalBroker = (signal: 'SIGSTOP' | 'SIGCONT'): void => {
    const pids = readdirSync('/proc')
      .filter((entry) => /^\d+$/.test(entry))
      .filter((pid) => {
        try {
          return readFileSync(`/proc/${pid}/cmdline`, 'utf8')
            .split('\0')
            .some((arg) => arg.endsWith('src/broker-main.ts'));
        } catch {
          return false; // The process ended while /proc was read.
        }
      });
    if (pids.length === 0) throw new Error(`no broker process to send ${signal} to`);
    for (const pid of pids) process.kill(Number(pid), signal);
  };

  // Pauses the stack's one broker, so it runs only when asked, on a stack nothing else uses
  // (docs/runbooks/tests-and-e2e.md section 3a).
  test('#774: a call made while the broker does not answer succeeds once it answers again', async () => {
    test.skip(process.env['E2E_BROKER_PAUSE'] !== '1', 'pauses the broker of the stack: set E2E_BROKER_PAUSE=1');
    const drop = await addGatewaySecret(world.runnerId);
    try {
      const runId = await runWith(NONE, `--fake-echo-env=${GW_NAME}`);
      const headers = bearer(await placeholderOf(runId, GW_NAME));
      let resume: NodeJS.Timeout | undefined;
      signalBroker('SIGSTOP');
      try {
        // Longer than one connect attempt of the gateway (10 s), so the first one fails.
        resume = setTimeout(() => signalBroker('SIGCONT'), 20_000);
        const done = await sendCalls(runId, [{ name: 'gw', method: 'GET', url: GW_URL, headers, waitMs: 60_000 }]);
        expectAnswered(done['gw']);
      } finally {
        clearTimeout(resume);
        signalBroker('SIGCONT');
      }
    } finally {
      await drop();
    }
  });

  test('#774: a call made while the broker stays down is answered 502 after the retry limit', async () => {
    test.skip(process.env['E2E_BROKER_PAUSE'] !== '1', 'pauses the broker of the stack: set E2E_BROKER_PAUSE=1');
    const drop = await addGatewaySecret(world.runnerId);
    try {
      const runId = await runWith(NONE, `--fake-echo-env=${GW_NAME}`);
      const headers = bearer(await placeholderOf(runId, GW_NAME));
      signalBroker('SIGSTOP');
      try {
        const sent = Date.now();
        // The gateway gives up after about 90 s; the client waits well past that.
        const call = { name: 'gw', method: 'GET', url: GW_URL, headers, waitMs: 150_000 };
        const done = await sendCalls(runId, [call], 'run', 160_000);
        expect(done['gw']?.status, done['gw']?.body).toBe(502);
        expect(done['gw']?.body).toContain('Agent Desk could not reach');
        // Not answered at the first failed attempt: it was tried again for most of the limit.
        expect(Date.now() - sent).toBeGreaterThan(60_000);
      } finally {
        signalBroker('SIGCONT');
      }
    } finally {
      await drop();
    }
  });

  test('#774: a call whose client leaves while the broker does not answer is never sent', async () => {
    test.skip(process.env['E2E_BROKER_PAUSE'] !== '1', 'pauses the broker of the stack: set E2E_BROKER_PAUSE=1');
    await setNetwork(NONE);
    const board = await startOn('board', '--fake-echo-env=FAKE_BOARD_TOKEN');
    const key = await placeholderOf(board.runId, 'FAKE_BOARD_TOKEN');
    const url = fakeHostsUrl(`/board/${BOARD}/${board.ticketRef}/comments?key=${encodeURIComponent(key)}`);
    const comment = (name: string, text: string, waitMs: number): BrokerCallSpec => ({
      name,
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json' },
      // Padded past what is buffered of a body nobody reads, so an unread one would hide that its client left.
      body: JSON.stringify({ text }).padEnd(512 * 1024, ' '),
      waitMs,
    });
    const abandoned = `e2e abandoned ${randomBytes(4).toString('hex')}`;
    const kept = `e2e kept ${randomBytes(4).toString('hex')}`;
    const posted = async (): Promise<string[]> =>
      (await fakeCardComments(world.page, { repoPath: BOARD, ticketRef: board.ticketRef })).map((c) => c.body);
    let resume: NodeJS.Timeout | undefined;
    signalBroker('SIGSTOP');
    try {
      resume = setTimeout(() => signalBroker('SIGCONT'), 20_000);
      // The first client leaves after the gateway's first attempt failed (10 s) and before the broker is back.
      const done = await sendCalls(board.runId, [
        comment('abandoned', abandoned, 14_000),
        comment('kept', kept, 60_000),
      ]);
      expect(done['abandoned']?.status, done['abandoned']?.body).toBe('error');
      expect(done['kept']?.status, done['kept']?.body).toBe(201);
    } finally {
      clearTimeout(resume);
      signalBroker('SIGCONT');
    }
    // Both calls waited on the same steps, so one that was to be sent has arrived well within this time.
    await world.page.waitForTimeout(10_000);
    const bodies = await posted();
    expect(bodies).toContain(kept);
    expect(bodies).not.toContain(abandoned);
  });

  /** What the run gateway holds, in all, of the bodies of requests that wait for the broker. */
  const HELD = 32 * 1024 * 1024;

  /**
   * A working board run, a comment to post whose body is padded to `padTo` bytes in the pod, and the comments the card
   * now has.
   */
  async function paddedComment(padTo: number) {
    await setNetwork(NONE);
    const board = await startOn('board', '--fake-echo-env=FAKE_BOARD_TOKEN');
    const key = await placeholderOf(board.runId, 'FAKE_BOARD_TOKEN');
    const text = `e2e padded ${randomBytes(4).toString('hex')}`;
    const call: BrokerCallSpec = {
      name: 'large',
      method: 'POST',
      url: fakeHostsUrl(`/board/${BOARD}/${board.ticketRef}/comments?key=${encodeURIComponent(key)}`),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
      padTo,
    };
    const posted = async (): Promise<string[]> =>
      (await fakeCardComments(world.page, { repoPath: BOARD, ticketRef: board.ticketRef })).map((c) => c.body);
    return { runId: board.runId, call, text, posted };
  }

  test('#774: a call with a body too large to hold succeeds once the broker answers again', async () => {
    test.skip(process.env['E2E_BROKER_PAUSE'] !== '1', 'pauses the broker of the stack: set E2E_BROKER_PAUSE=1');
    const { runId, call, text, posted } = await paddedComment(HELD + 1024 * 1024);
    let resume: NodeJS.Timeout | undefined;
    signalBroker('SIGSTOP');
    try {
      resume = setTimeout(() => signalBroker('SIGCONT'), 20_000);
      const done = await sendCalls(runId, [{ ...call, waitMs: 60_000 }]);
      expect(done['large']?.status, done['large']?.body).toBe(201);
    } finally {
      clearTimeout(resume);
      signalBroker('SIGCONT');
    }
    expect((await posted()).filter((body) => body === text)).toHaveLength(1);
  });

  test('#774: a call with a body just over the hold whose client leaves never arrives', async () => {
    test.skip(process.env['E2E_BROKER_PAUSE'] !== '1', 'pauses the broker of the stack: set E2E_BROKER_PAUSE=1');
    const { runId, call, text, posted } = await paddedComment(HELD + 64 * 1024);
    let resume: NodeJS.Timeout | undefined;
    signalBroker('SIGSTOP');
    try {
      // The gateway takes the body in after its first attempt (10 s), and the client's 14 s without data count from
      // then, so the broker stays paused well past that.
      resume = setTimeout(() => signalBroker('SIGCONT'), 40_000);
      const done = await sendCalls(runId, [{ ...call, waitMs: 14_000 }]);
      expect(done['large']?.status, done['large']?.body).toBe('error');
      // Until the broker is back, and then long enough for a request that was to be sent to arrive.
      await world.page.waitForTimeout(30_000);
    } finally {
      clearTimeout(resume);
      signalBroker('SIGCONT');
    }
    expect(await posted()).not.toContain(text);
  });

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
      const done = await callFrom(runId, { gw: GW_URL });
      expectBlockedCall(done['gw'], GW_HOST);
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
    await expectListed(runId, ['other.e2e.test, Agent run']);
  });

  test('TC-23.2: a Host that is allowed on its own is refused with 421 and nothing is listed', async () => {
    const runId = await runWith(limited(['allowed.e2e.test', 'second.e2e.test']));
    const done = await sendCalls(runId, fronted('second'));
    expect(done['fronted']?.status).toBe(421);
    expect(done['fronted']?.body.trim()).toBe(refusal('second'));
    await expectNothingBlocked(runId);
  });

  test('R3-1: an HTTP/2 answer that streams past the idle limit is not cut', async () => {
    const runId = await runWith(limited(['allowed.e2e.test']));
    // The gateway's idle limit is 120 s and fixed; the site keeps sending for 135 s.
    const url = e2eUrl('allowed', '/slow-stream?ms=135000&every=1000');
    const done = await sendCalls(runId, [{ name: 'slow', method: 'GET', url, h2: true }], 'run', 200_000);
    expect(done['slow']?.status, done['slow']?.body).toBe(200);
    expect(done['slow']?.body).toBe(`${'.'.repeat(135)}done`);
    await expectNothingBlocked(runId);
  });

  test('TC-27.1: a blocked call ends with an error answer, not a timeout, naming the site', async () => {
    const runId = await runWith(limited([]));
    // "At once": the answer, not only an error in the end, is due 15 s after the call is queued in an idle pod.
    const done = await callFrom(runId, { other: e2eUrl('other') }, 'run', 15_000);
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
    await expectListed(runId, ['paths.e2e.test, Agent run (some paths)']);
    await world.page.reload();
    await expect(blockedSection(world.page)).toContainText('paths.e2e.test, Agent run (some paths)');
    await expect(blockedSection(world.page)).not.toContainText('hidden-path');
  });

  test('TC-46.3: a wholly blocked site is listed with no mark and no path', async () => {
    const runId = await runWith(NONE);
    const done = await callFrom(runId, { other: e2eUrl('other', '/some/path') });
    expectBlockedCall(done['other'], 'other.e2e.test');
    await expectListed(runId, ['other.e2e.test, Agent run']);
    await world.page.reload();
    await expect.poll(() => blockedSitesOf(world.page), { timeout: 60_000 }).toEqual(['other.e2e.test, Agent run']);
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

/** A profile as people see it. */
type ProfileName = 'Setup' | 'Agent run';

const profileButton = (page: Page): Locator => page.getByRole('button', { name: /^Profile/ });

/** Opens the "Profile" dropdown and presses a profile. */
async function pickProfile(page: Page, name: ProfileName): Promise<void> {
  await profileButton(page).click();
  const list = page.getByRole('dialog', { name: 'Profile' });
  await list.getByRole('radio', { name: new RegExp(`^${name}`) }).click();
  await expect(list).toHaveCount(0);
  await expect(profileButton(page)).toHaveAccessibleName(new RegExp(`^Profile ${name} `));
}

const LEVEL_NAMES = { none: 'None', limited: 'Limited', full: 'Full' } as const;

/** The open tab shows each profile's setting; the rules and the checkbox are read at Limited, where they exist. */
async function expectBoth(page: Page, expected: Record<NetworkProfile, RunnerNetworkAccess>): Promise<void> {
  for (const [name, access] of [
    ['Setup', expected.setup],
    ['Agent run', expected.agent],
  ] as const) {
    await pickProfile(page, name);
    await expectLevel(page, LEVEL_NAMES[access.level]);
    if (access.level !== 'limited') continue;
    await expect(rulesBox(page)).toHaveValue(access.allowedRules.join('\n'));
    await expect(packagesBox(page)).toBeChecked({ checked: access.allowPackageManagers });
  }
}

/** Presses "Save changes" and waits for the toast that names the profile. */
async function save(page: Page, profile: ProfileName = 'Setup'): Promise<void> {
  await saveChanges(page).click();
  await expect(page.getByText(`${profile} network access saved`, { exact: true })).toBeVisible();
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

const networkOf = ({ networkProfiles }: RunnerDto) => networkProfiles;

/** Saves each profile of a runner through the API. */
async function setProfiles(
  runnerId: string,
  { setup, agent }: Record<NetworkProfile, RunnerNetworkAccess>,
): Promise<void> {
  await setRunnerNetworkById(world.page.request, runnerId, setup, 'setup');
  await setRunnerNetworkById(world.page.request, runnerId, agent, 'agent');
}

const auditTail = (runner: string, profile: ProfileName): string =>
  `updated network access for the ${profile} profile on runner ${runner}`;

/** The audit rows of one profile of `runner` on the loaded page. */
async function auditRows(page: Page, runner: string, profile: ProfileName): Promise<Locator> {
  await page.goto(auditUrl({ slug: world.handle }, world.projectId));
  await expect(page.getByRole('heading', { level: 1, name: 'Audit log' })).toBeVisible();
  await expect(page.locator('tbody tr').first()).toBeVisible();
  return page.locator('tbody tr').filter({ hasText: auditTail(runner, profile) });
}

/** The newest audit entry of that profile made by `who`, its changes opened; returns the changes table. */
async function openEntry(page: Page, who: string, runner: string, profile: ProfileName): Promise<Locator> {
  const rows = await auditRows(page, runner, profile);
  const row = rows.filter({ has: page.locator('td:nth-child(2)', { hasText: who }) }).first();
  await expect(row).toContainText(`${who} ${auditTail(runner, profile)}`);
  await expect(row.locator('time')).toBeVisible();
  // The actor, then the profile and the runner name, are in bold.
  await expect(row.locator('td:nth-child(3) > span b')).toHaveText([who, profile, runner]);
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

  test('#733 BR-6: TC-6.3 (#697 TC-5.2): both profiles of the Default runner of a new project are Limited', async () => {
    const { projectId } = await createBareProject(world.page, { network: 'default' });
    const runners = RunnerList.parse(
      await ok(await world.page.request.get(`/api/projects/${projectId}/runners`), 200, 'runners'),
    );
    const name = runners.items.find((r) => r.isDefault)?.name ?? '';
    await openTab(world.page, name, projectId);
    await expectBoth(world.page, { setup: limited([], true), agent: limited([], true) });
  });
});

test.describe('#733 BR-3 and BR-6: each profile is saved on its own, and a new runner starts Limited', () => {
  /** What the API stores for a new runner. */
  const NEW = limited([], true);

  test('#733 BR-3: TC-3.2: a save of Agent run at None leaves Setup at Full', async () => {
    const runner = await ownRunner(NEW);
    await setProfiles(runner.id, { setup: FULL, agent: limited(['agent.e2e.test'], true) });
    const page = world.adminA.page;
    await openTab(page, runner.name);
    await pickProfile(page, 'Agent run');
    await pickLevel(page, 'None');
    await save(page, 'Agent run');
    await openTab(page, runner.name);
    await expectBoth(page, { setup: FULL, agent: NONE });
  });

  test("#733 BR-3: TC-3.3: Setup's rule and cleared checkbox are kept, and Agent run is unchanged", async () => {
    const runner = await ownRunner(NEW);
    const page = world.adminA.page;
    await openTab(page, runner.name);
    await rulesBox(page).fill('pkg.e2e.test');
    await packagesBox(page).uncheck();
    await save(page);
    await openTab(page, runner.name);
    await expectBoth(page, { setup: limited(['pkg.e2e.test']), agent: NEW });
  });

  test('#733 BR-6: TC-6.2: a runner created with only a name has both profiles Limited', async () => {
    const page = world.adminA.page;
    const name = `na-${randomBytes(3).toString('hex')}`;
    await page.goto(runnersUrl());
    await page.getByRole('button', { name: 'New runner' }).click();
    const dialog = page.getByRole('dialog', { name: 'New runner' });
    await dialog.getByLabel('Name', { exact: true }).fill(name);
    await dialog.getByRole('button', { name: 'Create runner' }).click();
    await expect(dialog).toHaveCount(0);
    await page.reload();
    await openTab(page, name);
    await expectBoth(page, { setup: NEW, agent: NEW });
  });
});

test.describe('#733 BR-23: audit entries name the profile', () => {
  test('#733 BR-23: TC-23.2: saving Setup at Full adds one entry with who, when and old and new level', async () => {
    const runner = await ownRunner(limited([], true));
    const page = world.adminA.page;
    await openTab(page, runner.name);
    await pickLevel(page, 'Full');
    await save(page);
    await expect(await auditRows(page, runner.name, 'Agent run')).toHaveCount(0);
    await expect(await auditRows(page, runner.name, 'Setup')).toHaveCount(1);
    const changes = await openEntry(page, world.adminA.handle, runner.name, 'Setup');
    await expect(changeCells(changes, 'Network access')).toHaveText(['Network access', 'Limited', 'Full']);
  });

  test('#733 BR-23: TC-23.3: an Agent run rule and cleared box add one entry with old and new values', async () => {
    const runner = await ownRunner(limited([], true));
    const page = world.adminA.page;
    await openTab(page, runner.name);
    await pickProfile(page, 'Agent run');
    await rulesBox(page).fill('agent.e2e.test');
    await packagesBox(page).uncheck();
    await save(page, 'Agent run');
    await expect(await auditRows(page, runner.name, 'Setup')).toHaveCount(0);
    await expect(await auditRows(page, runner.name, 'Agent run')).toHaveCount(1);
    const changes = await openEntry(page, world.adminA.handle, runner.name, 'Agent run');
    await expect(changeCells(changes, 'Allowed sites')).toHaveText(['Allowed sites', 'None', 'agent.e2e.test']);
    await expect(changeCells(changes, 'Allow package managers')).toHaveText(['Allow package managers', 'On', 'Off']);
  });
});

test.describe('BR-40 and BR-44: the audit log', () => {
  test('TC-40.1: saving None adds an entry with who, when and old and new level', async () => {
    const runner = await ownRunner(limited([], true));
    const page = world.adminA.page;
    await openTab(page, runner.name);
    await pickLevel(page, 'None');
    await save(page);
    const changes = await openEntry(page, world.adminA.handle, runner.name, 'Setup');
    await expect(changeCells(changes, 'Network access')).toHaveText(['Network access', 'Limited', 'None']);
  });

  test('TC-40.2: an added rule and a cleared box show old and new values', async () => {
    const runner = await ownRunner(limited([], true));
    const page = world.adminA.page;
    await openTab(page, runner.name);
    await rulesBox(page).fill('allowed.e2e.test');
    await packagesBox(page).uncheck();
    await save(page);
    const changes = await openEntry(page, world.adminA.handle, runner.name, 'Setup');
    await expect(changeCells(changes, 'Allowed sites')).toHaveText(['Allowed sites', 'None', 'allowed.e2e.test']);
    await expect(changeCells(changes, 'Allow package managers')).toHaveText(['Allow package managers', 'On', 'Off']);
  });

  test('#733 BR-23: TC-23.4 (#697 TC-40.3): a save of either profile with nothing changed adds no entry', async () => {
    const runner = await ownRunner(limited(['allowed.e2e.test']));
    const page = world.adminA.page;
    const profiles = ['Setup', 'Agent run'] as const;
    // Saving the rule on the new runner is each profile's one entry.
    for (const profile of profiles) await expect(await auditRows(page, runner.name, profile)).toHaveCount(1);
    await openTab(page, runner.name);
    // Nothing changed: the control is not available.
    await expect(saveChanges(page)).toBeDisabled();
    // A save of the same setting through the API adds nothing either, for Setup and for Agent run.
    await setNetwork(limited(['allowed.e2e.test']), runner.id);
    for (const profile of profiles) await expect(await auditRows(page, runner.name, profile)).toHaveCount(1);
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
    const rows = await auditRows(a.page, runner.name, 'Setup');
    // The runner was made with its setting saved by the owner; the two admins' entries are the newer ones.
    for (const admin of [a, b]) {
      await expect(rows.filter({ has: a.page.locator('td:nth-child(2)', { hasText: admin.handle }) })).toHaveCount(1);
    }
  });
});

const PUT_FULL = { level: 'full', allowedRules: [], allowPackageManagers: true };
const getRunner = (page: Page, id: string) => page.request.get(`/api/runners/${id}`);
const putFull = (page: Page, id: string, profile: NetworkProfile) =>
  page.request.put(`/api/runners/${id}/network-profiles/${profile}`, { data: PUT_FULL });

/** What `ownRunner(limited(['allowed.e2e.test']))` stores in both profiles. */
const GUARDED = limited(['allowed.e2e.test']);
const UNCHANGED = { setup: GUARDED, agent: GUARDED };

test.describe('BR-41 and BR-42: who may see and change the setting', () => {
  for (const c of [
    { id: '#733 BR-24: TC-24.3 (#697 TC-41.3)', role: 'member' as const },
    { id: '#733 BR-24: TC-24.4 (#697 TC-41.4)', role: 'viewer' as const },
  ]) {
    test(`${c.id}: a ${c.role} gets Forbidden and 403 on reading and changing either profile`, async ({ browser }) => {
      const runner = await ownRunner(GUARDED);
      const who = await person(browser, world.orgId, `na-${c.role}`, c.role, inProject(world.projectId));
      await who.page.goto(tabUrl(runner.id));
      await expect(who.page.getByRole('heading', { name: "You don't have access" })).toBeVisible();
      for (const control of [profileButton, levelButton, rulesBox, packagesBox])
        await expect(control(who.page)).toHaveCount(0);
      expect((await getRunner(who.page, runner.id)).status()).toBe(403);
      expect((await putFull(who.page, runner.id, 'setup')).status()).toBe(403);
      expect((await putFull(who.page, runner.id, 'agent')).status()).toBe(403);

      const page = world.adminA.page;
      await openTab(page, runner.name);
      await expectBoth(page, UNCHANGED);
    });
  }

  test('#733 BR-24: TC-24.5: an org owner saves both profiles', async () => {
    const runner = await ownRunner(limited([], true));
    const page = world.page;
    await openTab(page, runner.name);
    await pickLevel(page, 'Full');
    await save(page);
    await pickProfile(page, 'Agent run');
    await pickLevel(page, 'None');
    await save(page, 'Agent run');
    await openTab(page, runner.name);
    await expectBoth(page, { setup: FULL, agent: NONE });
  });

  /** `who` gets 404 with no runner data on every route, and both profiles stay as they were. */
  async function expectNotFound(who: Person, runner: RunnerDto): Promise<void> {
    for (const res of [
      await getRunner(who.page, runner.id),
      await putFull(who.page, runner.id, 'setup'),
      await putFull(who.page, runner.id, 'agent'),
    ]) {
      expect(res.status()).toBe(404);
      const body = await res.text();
      for (const data of [runner.name, 'allowed.e2e.test', 'networkProfiles']) expect(body).not.toContain(data);
    }
    expect(networkOf(await readRunner(runner.id))).toEqual(networkOf(runner));
    const page = world.adminA.page;
    await openTab(page, runner.name);
    await expectBoth(page, UNCHANGED);
  }

  test('#733 BR-25: TC-25.1 (#697 TC-42.1): an admin of another project of the org gets 404', async ({ browser }) => {
    const runner = await ownRunner(GUARDED);
    const { projectId } = await createBareProject(world.page);
    const other = await person(browser, world.orgId, 'na-p1adm', 'admin', inProject(projectId));
    await expectNotFound(other, runner);
  });

  test('#733 BR-25: TC-25.2 (#697 TC-42.2): an admin of another org gets 404', async ({ browser }) => {
    const runner = await ownRunner(GUARDED);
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

test.describe('#733 BR-27: two admins save at once', () => {
  const NEW = limited([], true);

  test('#733 BR-27: TC-27.1: saves of different profiles from two open tabs are both kept', async () => {
    const runner = await ownRunner(NEW);
    const [a, b] = [world.adminA, world.adminB];
    await openTab(a.page, runner.name);
    await openTab(b.page, runner.name);
    await pickLevel(a.page, 'Full');
    await save(a.page);
    await pickProfile(b.page, 'Agent run');
    await pickLevel(b.page, 'None');
    await save(b.page, 'Agent run');
    for (const admin of [a, b]) {
      await admin.page.reload();
      await expectBoth(admin.page, { setup: FULL, agent: NONE });
    }
  });

  test('#733 BR-27: TC-27.2: of two saves of Setup at once the last applied is stored, both audited', async () => {
    const runner = await ownRunner(NEW);
    const [a, b] = [world.adminA, world.adminB];
    const put = (who: Person, access: RunnerNetworkAccess) =>
      who.page.request.put(`/api/runners/${runner.id}/network-profiles/setup`, { data: access });
    const [asNone, asFull] = await Promise.all([put(a, NONE), put(b, FULL)]);
    for (const [res, level] of [
      [asNone, 'none'],
      [asFull, 'full'],
    ] as const) {
      expect(RunnerDto.parse(await ok(res, 200, `save ${level}`)).networkProfiles.setup.level).toBe(level);
    }
    const stored = (await readRunner(runner.id)).networkProfiles.setup.level;

    const page = a.page;
    const rows = await auditRows(page, runner.name, 'Setup');
    await expect(rows).toHaveCount(2);
    const saves: { from: string; to: string }[] = [];
    for (const admin of [a, b]) {
      const row = rows.filter({ has: page.locator('td:nth-child(2)', { hasText: admin.handle }) });
      await expect(row).toHaveCount(1);
      await row.getByRole('button', { name: /^Show changes/ }).click();
      const cells = changeCells(row.getByRole('table', { name: 'Changes' }), 'Network access');
      await expect(cells).toHaveCount(3);
      const [, from = '', to = ''] = await cells.allTextContents();
      saves.push({ from, to });
    }
    // Rows sort by when each save began, not by when it was applied: the last applied one replaced the other's level.
    const last = saves.filter((save) => saves.some((other) => other !== save && other.to === save.from));
    expect(last.map((save) => save.to)).toEqual([LEVEL_NAMES[stored]]);
  });
});

// ---- Setup tests ----

const scriptTabUrl = (runnerId: string): string => `${runnersUrl()}?runner=${runnerId}&tab=script`;
const testLog = (page: Page): Locator => page.getByRole('log', { name: 'Test workspace terminal' });
const failureBanner = (page: Page): Locator => page.getByRole('status').filter({ hasText: 'Setup script failed' });
const blockedLine = (host: string): string => `Network access blocked ${host}.e2e.test.`;

/** What a setup test's pod logged: its setup container's log, then the agent container's. */
async function setupTestPodLog(id: string): Promise<string> {
  const setup = await readFile(`${FAKE_STATE_DIR}/kube/setup-test-${id}/setup-log`, 'utf8').catch(() => '');
  return setup + (await setupTestLogLines(id)).join('\n');
}

const latestTest = async (runnerId: string): Promise<SetupTestDto | null> =>
  SetupTestDto.nullable().parse(
    await ok(await world.page.request.get(`/api/runners/${runnerId}/setup-tests/latest`), 200, 'latest setup test'),
  );

async function saveScript(runnerId: string, body: string, page = world.page): Promise<void> {
  const api = page.request;
  const before = SetupScriptDto.nullable().parse(
    await ok(await api.get(`/api/runners/${runnerId}/setup-script`), 200, 'setup script'),
  );
  await ok(
    await api.put(`/api/runners/${runnerId}/setup-script`, { data: { body, baseVersion: before?.version ?? null } }),
    200,
    'save setup script',
  );
}

/** A runner of its own at `access`, with the dev Gateway secret when `gateway`. */
async function testRunner(access: RunnerNetworkAccess, gateway = false): Promise<RunnerDto> {
  const runner = await ownRunner(access);
  await setRunnerSizeById(world.page.request, runner.id, SMALL);
  if (gateway) await addGatewaySecret(runner.id);
  return runner;
}

/**
 * Saves a script that calls `urls` (the fake pod runs no script: `--fake-setup-hold` keeps the pod up while the calls
 * are queued in it; `--fake-setup-fail` makes setup fail), then presses "Test setup". Returns the test's id once its
 * setup has begun.
 */
async function startSetupTest(runnerId: string, urls: string[], fails = false): Promise<string> {
  const flags = fails ? '--fake-setup-hold --fake-setup-fail' : '--fake-setup-hold';
  await saveScript(runnerId, [`# ${flags}`, 'set -e', ...urls.map((u) => `curl -fsS ${u}`), ''].join('\n'));
  await world.page.goto(scriptTabUrl(runnerId));
  await world.page.getByRole('button', { name: 'Test setup' }).click();
  let id = '';
  await expect.poll(async () => (id = (await latestTest(runnerId))?.id ?? ''), { timeout: 30_000 }).not.toBe('');
  await expect
    .poll(() => setupTestPodLog(id), { timeout: 90_000, intervals: [200, 500, 1000] })
    .toContain('agentdesk: setup begin');
  return id;
}

/** Releases the held setup, waits for the result and opens the test's log on the runner's Setup script tab. */
async function openTestLog(runnerId: string, id: string, result: 'passed' | 'failed'): Promise<Locator> {
  await writeFile(`${FAKE_STATE_DIR}/kube/setup-test-${id}/release-setup`, '');
  await expect
    .poll(async () => (await latestTest(runnerId))?.status, { timeout: 120_000, intervals: [500, 1000, 2000] })
    .toBe(result);
  const page = world.page;
  await page.goto(scriptTabUrl(runnerId));
  // A test whose workspace is already gone shows the last-test banner; "View log" opens it.
  const viewLog = page.getByRole('button', { name: 'View log' });
  await expect(viewLog.or(testLog(page))).toBeVisible();
  if (await viewLog.isVisible()) await viewLog.click();
  await expect(testLog(page)).toBeVisible();
  return testLog(page);
}

/** The secret value is in neither the log on screen nor the pod's own log. */
async function expectNoSecret(id: string, log: Locator): Promise<void> {
  await expect(log).not.toContainText(FAKE_GATEWAY_SECRET_VALUE);
  expect(await setupTestPodLog(id)).not.toContain(FAKE_GATEWAY_SECRET_VALUE);
}

/** A None runner's setup test calls the Gateway secret's site with no header: it answers 401 and is not blocked. */
async function setupTestReachesGateway(): Promise<{ id: string; log: Locator }> {
  const runner = await testRunner(NONE, true);
  const id = await startSetupTest(runner.id, [GW_URL]);
  const done = await callFrom(id, { gw: GW_URL }, 'setup-test');
  expect(done['gw']?.status, done['gw']?.body).toBe(401);
  return { id, log: await openTestLog(runner.id, id, 'passed') };
}

test.describe('BR-21 and BR-26: what a setup test and its script reach', () => {
  test("TC-21.3: a setup test reaches the Gateway secret's site, gets 401 and logs no secret", async () => {
    const { id, log } = await setupTestReachesGateway();
    await expect(log).toContainText('-call gw 401');
    await expectNoSecret(id, log);
    await expect(log).not.toContainText('Network access blocked');
  });

  test('TC-26.1: a blocked call of the setup script is in the log and the test fails', async () => {
    const runner = await testRunner(NONE, true);
    const id = await startSetupTest(runner.id, [e2eUrl('other')], true);
    expectBlockedCall((await callFrom(id, { other: e2eUrl('other') }, 'setup-test'))['other'], 'other.e2e.test');
    const log = await openTestLog(runner.id, id, 'failed');
    await expect(log.getByText(blockedLine('other'), { exact: true })).toBeVisible();
    await expect(failureBanner(world.page)).toBeVisible();
  });

  test('TC-26.2: a setup test follows Setup and the agent follows Agent run', async () => {
    const api = world.page.request;
    const runner = await testRunner(limited([]));
    await setRunnerNetworkById(api, runner.id, limited(['pkg.e2e.test']), 'setup');
    const urls = { pkg: e2eUrl('pkg') };
    const id = await startSetupTest(runner.id, [urls.pkg]);
    expectAnswered((await callFrom(id, urls, 'setup-test'))['pkg']);
    const log = await openTestLog(runner.id, id, 'passed');
    await expect(log.getByText(blockedLine('pkg'), { exact: true })).toHaveCount(0);

    // The run is not held: the script loses its test seam first.
    await saveScript(runner.id, '# no setup\n');
    const makeDefault = async (runnerId: string): Promise<void> => {
      await ok(await api.post(`/api/runners/${runnerId}/default`), 200, `default runner ${runnerId}`);
    };
    try {
      await makeDefault(runner.id);
      const { runId } = await startOn('code', '');
      expectBlockedCall((await callFrom(runId, urls))['pkg'], 'pkg.e2e.test');
    } finally {
      await makeDefault(world.runnerId);
    }
  });

  test("TC-26.3: the Gateway secret's site answers a setup test 401 and no secret is in the log", async () => {
    const { id, log } = await setupTestReachesGateway();
    await expect(log).toContainText('-call gw 401');
    await expectNoSecret(id, log);
  });
});

test.describe('BR-31: blocked sites in a setup test', () => {
  /** A blocked line of a setup test names no phase: the test only ever uses Setup. */
  const expectNoPhase = async (log: Locator): Promise<void> => {
    await expect(log.getByText(/Network access blocked .*(Setup|Agent run)/)).toHaveCount(0);
    await expect(failureBanner(world.page).getByText(/Network access blocked .*(Setup|Agent run)/)).toHaveCount(0);
  };

  test('#733 BR-22: TC-22.1 (#697 TC-31.1): two blocked sites are a line each and "1 more", with no phase', async () => {
    const runner = await testRunner(NONE);
    const id = await startSetupTest(runner.id, [e2eUrl('a'), e2eUrl('a'), e2eUrl('b')], true);
    // `a` first, alone: it is the site the banner names.
    expectBlockedCall((await callFrom(id, { first: e2eUrl('a') }, 'setup-test'))['first'], 'a.e2e.test');
    await callFrom(id, { again: e2eUrl('a'), b: e2eUrl('b') }, 'setup-test');
    const log = await openTestLog(runner.id, id, 'failed');
    for (const host of ['a', 'b']) await expect(log.getByText(blockedLine(host), { exact: true })).toHaveCount(1);
    await expect(failureBanner(world.page)).toContainText(
      'Network access blocked a.e2e.test and 1 more. The log lists them all.',
    );
    await expectNoPhase(log);
  });

  test('TC-31.1: the log has one line per site and the banner names the first and how many more', async () => {
    const runner = await testRunner(NONE);
    const hosts = ['a', 'b', 'c', 'd'];
    const id = await startSetupTest(
      runner.id,
      hosts.map((h) => e2eUrl(h)),
      true,
    );
    // `a` first, alone: it is the site the banner names.
    expectBlockedCall((await callFrom(id, { first: e2eUrl('a') }, 'setup-test'))['first'], 'a.e2e.test');
    await callFrom(id, { again: e2eUrl('a'), b: e2eUrl('b'), c: e2eUrl('c'), d: e2eUrl('d') }, 'setup-test');
    const log = await openTestLog(runner.id, id, 'failed');
    for (const host of hosts) await expect(log.getByText(blockedLine(host), { exact: true })).toHaveCount(1);
    await expect(failureBanner(world.page)).toContainText(
      'Network access blocked a.e2e.test and 3 more. The log lists them all.',
    );
  });

  test('#733 BR-22: TC-22.2 (#697 TC-31.2): with one blocked site the banner and the log line name it', async () => {
    const runner = await testRunner(NONE);
    const id = await startSetupTest(runner.id, [e2eUrl('a')], true);
    await callFrom(id, { a: e2eUrl('a') }, 'setup-test');
    const log = await openTestLog(runner.id, id, 'failed');
    await expect(log.getByText(blockedLine('a'), { exact: true })).toHaveCount(1);
    await expect(failureBanner(world.page).getByText(blockedLine('a'), { exact: true })).toBeVisible();
    await expectNoPhase(log);
  });
});

test.describe('BR-29 and BR-30: the Blocked sites list', () => {
  const items = (page: Page): Locator =>
    page.getByRole('list', { name: 'Blocked sites', exact: true }).getByRole('listitem');

  /** A working None run that stays working. */
  async function workingRun(): Promise<string> {
    await setNetwork(NONE);
    return (await startOn('code', '--fake-long-turn', 'running')).runId;
  }

  test('TC-29.1: the section appears on the open run page, the site once and not a link', async () => {
    const runId = await workingRun();
    const page = await openRunPage(runId);
    await expect(blockedSection(page)).toHaveCount(0);
    await callFrom(runId, { first: e2eUrl('other') });
    await callFrom(runId, { second: e2eUrl('other') });
    const section = blockedSection(page);
    await expect(section).toContainText('1 site', { timeout: 60_000 });
    await expect(section.getByText('This run was not allowed to reach these sites.')).toBeVisible();
    await expect(section.getByRole('button', { name: 'Hide' })).toHaveAttribute('aria-expanded', 'true');
    await expect(items(page)).toHaveText(['other.e2e.test, Agent run']);
    await expect(section.getByRole('link')).toHaveCount(0);
  });

  test('TC-29.2: an ended run still lists the site once after a reload', async () => {
    const runId = await workingRun();
    await callFrom(runId, { other: e2eUrl('other') });
    const page = await openRunPage(runId);
    await runHeader(page).getByRole('button', { name: 'Stop session' }).click();
    await page.getByRole('dialog', { name: 'Stop the session?' }).getByRole('button', { name: 'Stop session' }).click();
    await waitForStatus(page, runId, 'paused', 90_000);
    await page.reload();
    await expect(items(page)).toHaveText(['other.e2e.test, Agent run'], { timeout: 60_000 });
  });

  test('TC-29.7: an admin of another org gets 404 and no site name', async ({ browser }) => {
    const runId = await runWith(NONE);
    await callFrom(runId, { other: e2eUrl('other') });
    await expectListed(runId, ['other.e2e.test, Agent run']);
    const pa = await asPlatformAdmin();
    let orgB: string;
    try {
      const tag = randomBytes(4).toString('hex');
      orgB = (await createOrg(pa, `na org ${tag}`, `na-org-${tag}`)).id;
    } finally {
      await pa.dispose();
    }
    const other = await person(browser, orgB, 'na-bsites', 'admin', { type: 'org' });
    const res = await other.page.request.get(`/api/runs/${runId}/blocked-sites`);
    expect(res.status()).toBe(404);
    expect(await res.text()).not.toContain('other.e2e.test');
  });

  test('TC-30.3: 120 sites are each listed once, before and after a reload and after the run ended', async () => {
    const runId = await runWith(NONE);
    const hosts = Array.from({ length: 120 }, (_, i) => `h${i}.many.e2e.test`);
    await callFrom(runId, Object.fromEntries(hosts.map((host, i) => [`h${i}`, `https://${host}/`])));
    await expect.poll(async () => (await runOf(world.page, runId)).blockedSiteCount, { timeout: 60_000 }).toBe(120);

    const expectAll = async (): Promise<void> => {
      await expect(blockedSection(world.page)).toContainText('120 sites', { timeout: 60_000 });
      await expect(items(world.page).first()).toBeVisible();
      expect((await blockedSitesOf(world.page)).sort()).toEqual(hosts.map((host) => `${host}, Agent run`).sort());
    };
    const page = await openRunPage(runId);
    await expectAll();
    await page.reload();
    await expectAll();
    await ok(await page.request.post(`/api/runs/${runId}/finish`), 202, 'finish');
    await waitForStatus(page, runId, 'succeeded', 90_000);
    await page.reload();
    await expectAll();
  });
});

// ---- A running pod keeps its setting; a new pod takes the saved one ----

/** Saves `change` to a profile of the default runner on its "Network access" tab, then reads it back there. */
async function saveInTab(
  level: 'None' | 'Limited' | 'Full',
  change: { rules?: string; packages?: boolean } = {},
  profile: ProfileName = 'Agent run',
): Promise<void> {
  const page = world.adminA.page;
  const { name } = await readRunner(world.runnerId);
  await openTab(page, name);
  await pickProfile(page, profile);
  await pickLevel(page, level);
  if (change.rules !== undefined) await rulesBox(page).fill(change.rules);
  if (change.packages !== undefined) await packagesBox(page).setChecked(change.packages);
  await save(page, profile);
  await openTab(page, name);
  await pickProfile(page, profile);
  await expectLevel(page, level);
  if (change.rules !== undefined) await expect(rulesBox(page)).toHaveValue(change.rules);
  if (change.packages !== undefined) await expect(packagesBox(page)).toBeChecked({ checked: change.packages });
}

const ALLOWED = e2eUrl('allowed');

test.describe('BR-32: a running pod keeps the setting it started with', () => {
  test('TC-32.1: saved at None, the running Limited run reaches and is refused the same sites', async () => {
    const runId = await runWith(limited(['allowed.e2e.test']));
    const first = await callFrom(runId, { allowed: ALLOWED, other: e2eUrl('other') });
    expectAnswered(first['allowed']);
    expectBlockedCall(first['other'], 'other.e2e.test');
    await saveInTab('None');
    const again = await callFrom(runId, { allowedAgain: ALLOWED, otherAgain: e2eUrl('other') });
    expectAnswered(again['allowedAgain']);
    expectBlockedCall(again['otherAgain'], 'other.e2e.test');
  });

  test('TC-32.2: saved at Full, the running None run is still refused', async () => {
    const runId = await runWith(NONE);
    expectBlockedCall((await callFrom(runId, { other: e2eUrl('other') }))['other'], 'other.e2e.test');
    await saveInTab('Full');
    expectBlockedCall((await callFrom(runId, { again: e2eUrl('other') }))['again'], 'other.e2e.test');
  });

  test('TC-32.3: after a save at None, "Keep session" keeps the pod and its setting', async () => {
    // "Keep session" shows only near the end of the default idle time (300 s).
    test.setTimeout(420_000);
    const runId = await runWith(limited(['allowed.e2e.test']));
    await saveInTab('None');
    const page = await openRunPage(runId);
    const kept = page.waitForResponse((r) => r.url().endsWith(`/api/runs/${runId}/session-extensions`));
    await page.getByRole('button', { name: 'Keep session' }).click();
    expect((await kept).status()).toBe(202);
    expectAnswered((await callFrom(runId, { allowed: ALLOWED }))['allowed']);
  });

  test('TC-32.4: new rules and package managers do not apply to the running run', async () => {
    const runId = await runWith(limited(['allowed.e2e.test']));
    await saveInTab('Limited', { rules: 'second.e2e.test', packages: true });
    const done = await callFrom(runId, { allowed: ALLOWED, second: e2eUrl('second'), registry: REGISTRY });
    expectAnswered(done['allowed']);
    expectBlockedCall(done['second'], 'second.e2e.test');
    expectBlockedCall(done['registry'], 'registry.npmjs.org');
  });
});

const resumeButton = (page: Page): Locator => page.getByRole('button', { name: 'Resume', exact: true });

/** "Stop session" on a waiting run (no confirm), then Paused with Resume on its page. */
async function stopWaitingRun(runId: string): Promise<Page> {
  const page = await openRunPage(runId);
  await runHeader(page).getByRole('button', { name: 'Stop session' }).click();
  await waitForStatus(page, runId, 'paused', 90_000);
  await expect(resumeButton(page)).toBeVisible({ timeout: 30_000 });
  return page;
}

async function resumeRun(page: Page, runId: string): Promise<void> {
  await resumeButton(page).click();
  await waitForStatus(page, runId, 'idle', 90_000);
}

/** Queues one call to the allowed site from the run's new pod and expects it refused. */
async function expectNowBlocked(runId: string): Promise<void> {
  expectBlockedCall((await callFrom(runId, { after: ALLOWED }))['after'], 'allowed.e2e.test');
}

async function patchProject(page: Page, projectId: string, data: UpdateProjectRequest): Promise<void> {
  await ok(await page.request.patch(`/api/projects/${projectId}`, { data }), 200, 'update project');
}

test.describe('BR-38: a new pod takes the saved setting', () => {
  test('TC-38.1: a new run after a save at None is refused the site the old rules allowed', async () => {
    await setNetwork(limited(['allowed.e2e.test']));
    await saveInTab('None');
    const { runId } = await startOn('code', '');
    await expectNowBlocked(runId);
  });

  test('TC-38.2: a run stopped, saved at None and resumed is refused', async () => {
    const runId = await runWith(limited(['allowed.e2e.test']));
    expectAnswered((await callFrom(runId, { before: ALLOWED }))['before']);
    const page = await stopWaitingRun(runId);
    await saveInTab('None');
    await resumeRun(page, runId);
    await expectNowBlocked(runId);
  });

  test('TC-38.3: a run paused at None and resumed after a save of a rule for the site is answered', async () => {
    const runId = await runWith(NONE);
    expectBlockedCall((await callFrom(runId, { before: ALLOWED }))['before'], 'allowed.e2e.test');
    const page = await stopWaitingRun(runId);
    // The case allows "Full or Limited with that rule"; only the second keeps the gateway, where the URL resolves.
    await saveInTab('Limited', { rules: 'allowed.e2e.test' });
    await resumeRun(page, runId);
    expectAnswered((await callFrom(runId, { after: ALLOWED }))['after']);
  });

  test('TC-38.4: a run freed while it waits for a reply, saved at None, is refused after the reply', async () => {
    const { page, projectId } = world;
    await setNetwork(limited(['allowed.e2e.test']));
    let started38: { runId: string; ticketRef: string };
    await patchProject(page, projectId, { idleEndSeconds: 30 });
    try {
      started38 = await startOn('code', '');
      // Nobody types and no terminal is open: the pod is freed and the run is paused.
      await waitForStatus(page, started38.runId, 'paused', 120_000);
    } finally {
      await patchProject(page, projectId, { idleEndSeconds: 300 });
    }
    const { runId, ticketRef } = started38;
    await saveInTab('None');
    const reply = await postFakeComment(page.request, {
      side: 'code',
      repoPath: REPO,
      ticketRef,
      body: '/reply continue',
      authorHandle: world.codeAuthor.providerLogin,
      authorId: world.codeAuthor.providerUserId,
      projectId,
    });
    expect(reply.outcome).toBe('reply_delivered');
    await waitForStatus(page, runId, 'idle', 90_000);
    await expectNowBlocked(runId);
  });

  test('TC-38.5: a run that lost its pod and resumed by itself is refused', async () => {
    const { page, projectId } = world;
    await patchProject(page, projectId, { autoResumeMax: 1 });
    await setNetwork(limited(['allowed.e2e.test']));
    const { runId } = await startOn('code', '--fake-long-turn', 'running');
    await saveInTab('None');
    await touchPodFile(runId, 'hardkill');
    // The resumed pod runs no turn, so `idle` means it is up.
    await waitForStatus(page, runId, 'idle', 120_000);
    await expectNowBlocked(runId);
  });

  test('TC-38.7: a finished run reopened after a save at None is refused', async () => {
    await setNetwork(limited(['allowed.e2e.test']));
    const { runId } = await startOn('code', '--fake-done', 'done');
    await ok(await world.page.request.post(`/api/runs/${runId}/finish`), 202, 'finish');
    await waitForStatus(world.page, runId, 'succeeded', 90_000);
    await saveInTab('None');
    const page = await openRunPage(runId);
    await page.getByRole('button', { name: 'Reopen session', disabled: false }).click();
    await waitForStatus(page, runId, 'done', 90_000);
    await expectNowBlocked(runId);
  });

  test('TC-38.8: a setup test after a save at None is refused the site and logs it', async () => {
    const runner = await testRunner(limited(['allowed.e2e.test']));
    await setNetwork(NONE, runner.id);
    const id = await startSetupTest(runner.id, [ALLOWED]);
    expectBlockedCall((await callFrom(id, { allowed: ALLOWED }, 'setup-test'))['allowed'], 'allowed.e2e.test');
    const log = await openTestLog(runner.id, id, 'passed');
    await expect(log.getByText(blockedLine('allowed'), { exact: true })).toBeVisible();
  });
});

test.describe('BR-38: a requeued run takes the saved setting', () => {
  test.describe.configure({ timeout: 420_000 });

  /** One run's reservation: the org has room for one. */
  const UNIT: RunnerSize = { cpuMillicores: 500, memoryMiB: 512 };

  test('TC-38.6: a run requeued at its time limit after a save at None is refused', async ({ browser }) => {
    const ctx = await browser.newContext();
    contexts.push(ctx);
    const page = await ctx.newPage();
    const { handle, projectId } = await signInAndCreateProject(page);
    const runnerId = await defaultRunnerId(page.request, projectId);
    await setRunnerSizeById(page.request, runnerId, UNIT);
    await setRunnerNetworkById(page.request, runnerId, limited(['allowed.e2e.test']));
    await patchProject(page, projectId, { timeoutSeconds: 60, autoRequeue: true });
    const pa = await asPlatformAdmin();
    try {
      await seedOrgLimits(pa, await platformOrgIdBySlug(pa, handle), {
        cpu: { guaranteed: 0, maximum: UNIT.cpuMillicores },
        memory: { guaranteed: 0, maximum: UNIT.memoryMiB },
      });
    } finally {
      await pa.dispose();
    }
    const runs: string[] = [];
    try {
      const a = await commentOnNewTicket(page, handle, projectId, '/code-review --fake-long-turn');
      runs.push(a);
      await waitForStatus(page, a, 'running', 90_000);
      await setRunnerNetworkById(page.request, runnerId, NONE);
      const b = await commentOnNewTicket(page, handle, projectId, '/code-review');
      runs.push(b);
      // At its time limit the working run gives its pod to the waiting one.
      await waitForStatus(page, a, 'queued', 150_000);
      await waitForStatus(page, b, 'idle', 90_000);
      await ok(await page.request.post(`/api/runs/${b}/finish`), 202, 'finish');
      await waitForStatus(page, a, 'idle', 120_000);
      await expectNowBlocked(a);
    } finally {
      for (const runId of runs) await page.request.post(`/api/runs/${runId}/cancel`).catch(() => null);
    }
  });
});

// ---- #733: the network of each phase ----

/** A file of the run's current fake pod ('' when there is none). */
const podFile = (runId: string, name: 'log' | 'setup-log'): Promise<string> =>
  readFile(`${FAKE_STATE_DIR}/kube/run-${runId}/${name}`, 'utf8').catch(() => '');

async function waitForSetupBegin(runId: string): Promise<void> {
  await expect
    .poll(() => podFile(runId, 'setup-log'), { timeout: 90_000, intervals: [200, 500, 1000] })
    .toContain('agentdesk: setup begin');
}

/**
 * Saves both profiles and a held setup script (with the fake pod's `script` flags) on the default runner, starts a run
 * with `flags` and returns its id once setup has begun.
 */
async function startHeldRun(
  profiles: Record<NetworkProfile, RunnerNetworkAccess>,
  { flags = '', script = '' }: { flags?: string; script?: string } = {},
): Promise<string> {
  await setProfiles(world.runnerId, profiles);
  scripted = true;
  await saveScript(world.runnerId, `# --fake-setup-hold ${script}\n`);
  const { runId } = await commentRun('code', flags);
  await waitForSetupBegin(runId);
  return runId;
}

const writeRelease = (runId: string): Promise<void> =>
  writeFile(`${FAKE_STATE_DIR}/kube/run-${runId}/release-setup`, '');

/** Lets a held setup pass. Returns once the agent's session has started (its calls are the agent's from then on). */
async function releaseSetup(
  runId: string,
  until: 'idle' | 'running' | 'done' = 'idle',
  page = world.page,
): Promise<void> {
  await writeRelease(runId);
  await expect
    .poll(() => podFile(runId, 'log'), { timeout: 90_000, intervals: [200, 500, 1000] })
    .toContain('agentdesk: session started');
  await waitForStatus(page, runId, until, 90_000);
}

/** Lets a held `--fake-setup-fail` setup fail. */
async function releaseFailingSetup(runId: string): Promise<void> {
  await writeRelease(runId);
  await waitForStatus(world.page, runId, 'failed', 90_000);
}

/** The run page says setup failed. */
async function expectSetupFailedNotice(page: Page): Promise<void> {
  await expect(page.getByText(/Setup failed after .*: the setup script/)).toBeVisible();
}

const PKG = e2eUrl('pkg');
const AGENT_SITE = e2eUrl('agent');
const OTHER = e2eUrl('other');
const PKG_IN_SETUP = { setup: limited(['pkg.e2e.test']), agent: limited([]) };
const PKG_IN_AGENT = { setup: limited([]), agent: limited(['pkg.e2e.test']) };

test.describe('#733 BR-9 and BR-10: setup is held to Setup, the agent to Agent run', () => {
  test('#733 BR-9: TC-9.1: a call in setup to a site Setup allows is answered and not listed', async () => {
    const runId = await startHeldRun(PKG_IN_SETUP);
    expectAnswered((await callFrom(runId, { pkg: PKG }))['pkg']);
    await releaseSetup(runId);
    await expectNothingBlocked(runId);
  });

  test('#733 BR-9: TC-9.2: a call in setup to a site only Agent run allows is refused and listed for Setup', async () => {
    const runId = await startHeldRun(PKG_IN_AGENT);
    expectBlockedCall((await callFrom(runId, { pkg: PKG }))['pkg'], 'pkg.e2e.test');
    await expectListed(runId, ['pkg.e2e.test, Setup']);
  });

  test("#733 BR-10: TC-10.1: the site setup reached is refused to the agent's call and listed for Agent run", async () => {
    const runId = await startHeldRun(PKG_IN_SETUP);
    expectAnswered((await callFrom(runId, { setup: PKG }))['setup']);
    await releaseSetup(runId);
    expectBlockedCall((await callFrom(runId, { agent: PKG }))['agent'], 'pkg.e2e.test');
    await expectListed(runId, ['pkg.e2e.test, Agent run']);
  });

  test('#733 BR-10: TC-10.2: a site Agent run allows answers the agent and nothing is listed', async () => {
    const runId = await startHeldRun({ setup: limited([]), agent: limited(['agent.e2e.test']) });
    await releaseSetup(runId);
    expectAnswered((await callFrom(runId, { agent: AGENT_SITE }))['agent']);
    await expectNothingBlocked(runId);
  });

  test("#733 BR-10: TC-10.3: the agent's first call is already held to Agent run", async () => {
    const runId = await startHeldRun(PKG_IN_SETUP, {
      flags: brokerCallsFlag([{ name: 'first', method: 'GET', url: PKG }]),
    });
    await releaseSetup(runId);
    await expect
      .poll(async () => (await brokerCalls(runId)).length, { timeout: 60_000, intervals: [200, 500, 1000] })
      .toBe(1);
    expectBlockedCall((await brokerCalls(runId))[0], 'pkg.e2e.test');
    await expectListed(runId, ['pkg.e2e.test, Agent run']);
  });
});

/** `refused`: the phase that is refused (the other one is Full and answers). */
const PAIRS = [
  { id: 'TC-12.1', name: 'Setup Full, Agent run None', setup: FULL, agent: NONE, refused: 'agent' },
  { id: 'TC-12.2', name: 'Setup None, Agent run Full', setup: NONE, agent: FULL, refused: 'setup' },
  { id: 'TC-12.3', name: 'Setup Full, Agent run Limited', setup: FULL, agent: limited([]), refused: 'agent' },
  { id: 'TC-12.4', name: 'Setup Limited, Agent run Full', setup: limited([]), agent: FULL, refused: 'setup' },
] as const;

test.describe('#733 BR-12: each phase follows its own level', () => {
  for (const pair of PAIRS) {
    test(`#733 BR-12: ${pair.id}: with ${pair.name} only the ${pair.refused} call is refused`, async () => {
      const expectPhase = (phase: NetworkProfile, result: BrokerCallResult | undefined): void => {
        if (phase === pair.refused) expectBlockedCall(result, 'other.e2e.test');
        else expectAnswered(result);
      };
      const runId = await startHeldRun({ setup: pair.setup, agent: pair.agent });
      expectPhase('setup', (await callFrom(runId, { setup: OTHER }))['setup']);
      await releaseSetup(runId);
      expectPhase('agent', (await callFrom(runId, { agent: OTHER }))['agent']);
      await expectListed(runId, [`other.e2e.test, ${pair.refused === 'setup' ? 'Setup' : 'Agent run'}`]);
    });
  }
});

test.describe('#733 BR-14: a failed setup ends the run', () => {
  test('#733 BR-14: TC-14.1: after a failed setup the agent never starts and its prompt call is never made', async () => {
    const runId = await startHeldRun(
      { setup: limited([]), agent: FULL },
      { flags: brokerCallsFlag([{ name: 'prompt', method: 'GET', url: OTHER }]), script: '--fake-setup-fail' },
    );
    // The worker deletes the pod once the run has failed, so its log is kept as it is read.
    let log = await podFile(runId, 'log');
    expect(log).toContain('agentdesk: agent ');
    await writeRelease(runId);
    await expect
      .poll(
        async () => {
          log = (await podFile(runId, 'log')) || log;
          return (await runOf(world.page, runId)).status;
        },
        { timeout: 90_000, intervals: [50, 100, 200] },
      )
      .toBe('failed');
    expect(log).not.toMatch(/agentdesk: (broker-call|session started|state )/);
    expect((await runOf(world.page, runId)).failureStage).toBe('setup');
    const page = await openRunPage(runId);
    await expectSetupFailedNotice(page);
    await expect(page.getByText(/Fake agent reply/)).toHaveCount(0);
    await expect(blockedSection(page)).toHaveCount(0);
  });

  test('#733 BR-14: TC-14.2: a site blocked in a setup that then fails is listed for Setup', async () => {
    const runId = await startHeldRun(both(limited([])), { script: '--fake-setup-fail' });
    expectBlockedCall((await callFrom(runId, { other: OTHER }))['other'], 'other.e2e.test');
    await releaseFailingSetup(runId);
    expect((await runOf(world.page, runId)).failureStage).toBe('setup');
    await expectListed(runId, ['other.e2e.test, Setup']);
    await expectSetupFailedNotice(world.page);
  });
});

test.describe('#733 BR-15: a run keeps both profiles it started with', () => {
  test('#733 BR-15: TC-15.1: saves made while setup runs change neither phase of the run', async () => {
    const runId = await startHeldRun({ setup: limited(['pkg.e2e.test']), agent: limited(['agent.e2e.test']) });
    await saveInTab('None', {}, 'Setup');
    await saveInTab('Full');
    expectAnswered((await callFrom(runId, { pkg: PKG }))['pkg']);
    await releaseSetup(runId);
    const done = await callFrom(runId, { agent: AGENT_SITE, other: OTHER });
    expectAnswered(done['agent']);
    expectBlockedCall(done['other'], 'other.e2e.test');
  });

  test('#733 BR-15: TC-15.2: Agent run saved at Full, the working None run is still refused', async () => {
    await setProfiles(world.runnerId, { setup: limited([]), agent: NONE });
    const { runId } = await startOn('code', '');
    expectBlockedCall((await callFrom(runId, { other: OTHER }))['other'], 'other.e2e.test');
    await saveInTab('Full');
    expectBlockedCall((await callFrom(runId, { again: OTHER }))['again'], 'other.e2e.test');
  });

  test('#733 BR-15: TC-15.3: saves of both profiles leave the working run as it started', async () => {
    const runId = await runWith(limited(['agent.e2e.test']));
    expectAnswered((await callFrom(runId, { before: AGENT_SITE }))['before']);
    await saveInTab('Full', {}, 'Setup');
    await saveInTab('None');
    const done = await callFrom(runId, { agent: AGENT_SITE, other: OTHER });
    expectAnswered(done['agent']);
    expectBlockedCall(done['other'], 'other.e2e.test');
  });
});

test.describe('#733 BR-16: a new pod and a setup test take the saved profiles', () => {
  test('#733 BR-16: TC-16.1: a new run takes the last saved rules in both phases', async () => {
    await setNetwork(limited(['old.e2e.test']));
    const runId = await startHeldRun(both(limited(['new.e2e.test'])));
    const urls = { new: e2eUrl('new'), old: e2eUrl('old') };
    const inSetup = await callFrom(runId, urls);
    expectAnswered(inSetup['new']);
    expectBlockedCall(inSetup['old'], 'old.e2e.test');
    await releaseSetup(runId);
    const inAgent = await callFrom(runId, { newAgent: urls.new, oldAgent: urls.old });
    expectAnswered(inAgent['newAgent']);
    expectBlockedCall(inAgent['oldAgent'], 'old.e2e.test');
  });

  test('#733 BR-16: TC-16.2: a stopped run resumed after a save of Agent run at None is refused', async () => {
    const runId = await runWith(limited(['agent.e2e.test']));
    expectAnswered((await callFrom(runId, { before: AGENT_SITE }))['before']);
    const page = await stopWaitingRun(runId);
    await saveInTab('None');
    await resumeRun(page, runId);
    expectBlockedCall((await callFrom(runId, { after: AGENT_SITE }))['after'], 'agent.e2e.test');
  });

  test('#733 BR-16: TC-16.3: a setup test after a save of Setup at None is refused the site', async () => {
    const runner = await testRunner(limited(['pkg.e2e.test']));
    await setRunnerNetworkById(world.page.request, runner.id, NONE, 'setup');
    const id = await startSetupTest(runner.id, [PKG]);
    expectBlockedCall((await callFrom(id, { pkg: PKG }, 'setup-test'))['pkg'], 'pkg.e2e.test');
    const log = await openTestLog(runner.id, id, 'passed');
    await expect(log.getByText(blockedLine('pkg'), { exact: true })).toBeVisible();
  });
});

test.describe('#733 BR-13: a setup test follows Setup only', () => {
  /** A runner of its own with a profile per phase. */
  async function testRunnerWith(profiles: Record<NetworkProfile, RunnerNetworkAccess>): Promise<RunnerDto> {
    const runner = await testRunner(NONE);
    await setProfiles(runner.id, profiles);
    return runner;
  }

  test('#733 BR-13: TC-13.1: with Agent run at None a setup test reaches what Setup allows and passes', async () => {
    const runner = await testRunnerWith({ setup: limited(['pkg.e2e.test']), agent: NONE });
    const id = await startSetupTest(runner.id, [PKG]);
    expectAnswered((await callFrom(id, { pkg: PKG }, 'setup-test'))['pkg']);
    const log = await openTestLog(runner.id, id, 'passed');
    await expect(log.getByText(blockedLine('pkg'), { exact: true })).toHaveCount(0);
  });

  test('#733 BR-13: TC-13.2: with Agent run at Full a setup test at None is refused and fails', async () => {
    const runner = await testRunnerWith({ setup: NONE, agent: FULL });
    const id = await startSetupTest(runner.id, [OTHER], true);
    expectBlockedCall((await callFrom(id, { other: OTHER }, 'setup-test'))['other'], 'other.e2e.test');
    const log = await openTestLog(runner.id, id, 'failed');
    await expect(log.getByText(blockedLine('other'), { exact: true })).toBeVisible();
    await expect(failureBanner(world.page)).toBeVisible();
  });

  test("#733 BR-13: TC-13.3: a plugin's site that only Agent run allows is refused to a setup test", async () => {
    const runner = await testRunnerWith({ setup: limited([]), agent: limited(['plugins.e2e.test']) });
    // The fake installs nothing: the call is queued as the plugin's own.
    const plugins = e2eUrl('plugins');
    const id = await startSetupTest(runner.id, [plugins]);
    expectBlockedCall((await callFrom(id, { plugins }, 'setup-test'))['plugins'], 'plugins.e2e.test');
    const log = await openTestLog(runner.id, id, 'passed');
    await expect(log.getByText(blockedLine('plugins'), { exact: true })).toBeVisible();
  });
});

/** The continued run's new pod ran no setup, is refused the site only Setup allows and lists it for Agent run. */
async function expectAgentRunOnly(runId: string, home: RunHome = world): Promise<void> {
  expectBlockedCall((await callFrom(runId, { continued: PKG }))['continued'], 'pkg.e2e.test');
  const log = await podFile(runId, 'log');
  expect(log).toContain('agentdesk: session resumed');
  expect((await podFile(runId, 'setup-log')) + log).not.toContain('agentdesk: setup begin');
  await expectListed(runId, ['pkg.e2e.test, Agent run'], home);
}

test.describe('#733 BR-17: a continued session follows Agent run only', () => {
  test('#733 BR-17: TC-17.1: a stopped run that is resumed runs no setup', async () => {
    const runId = await startHeldRun(PKG_IN_SETUP);
    await releaseSetup(runId);
    const page = await stopWaitingRun(runId);
    await resumeRun(page, runId);
    await expectAgentRunOnly(runId);
  });

  test('#733 BR-17: TC-17.2: a finished run that is reopened runs no setup', async () => {
    const runId = await startHeldRun(PKG_IN_SETUP, { flags: '--fake-done' });
    await releaseSetup(runId, 'done');
    await ok(await world.page.request.post(`/api/runs/${runId}/finish`), 202, 'finish');
    await waitForStatus(world.page, runId, 'succeeded', 90_000);
    const page = await openRunPage(runId);
    await page.getByRole('button', { name: 'Reopen session', disabled: false }).click();
    await waitForStatus(page, runId, 'done', 90_000);
    await expectAgentRunOnly(runId);
  });
});

test.describe('#733 BR-17: a requeued run follows Agent run only', () => {
  test.describe.configure({ timeout: 420_000 });

  /** One run's reservation: the org has room for one. */
  const UNIT: RunnerSize = { cpuMillicores: 500, memoryMiB: 512 };

  test('#733 BR-17: TC-17.3: a run requeued at its time limit runs no setup', async ({ browser }) => {
    const ctx = await browser.newContext();
    contexts.push(ctx);
    const page = await ctx.newPage();
    const { handle, projectId } = await signInAndCreateProject(page);
    const runnerId = await defaultRunnerId(page.request, projectId);
    await setRunnerSizeById(page.request, runnerId, UNIT);
    await setRunnerNetworkById(page.request, runnerId, PKG_IN_SETUP.setup, 'setup');
    await setRunnerNetworkById(page.request, runnerId, PKG_IN_SETUP.agent, 'agent');
    await saveScript(runnerId, '# --fake-setup-hold\n', page);
    await patchProject(page, projectId, { timeoutSeconds: 60, autoRequeue: true });
    const pa = await asPlatformAdmin();
    try {
      await seedOrgLimits(pa, await platformOrgIdBySlug(pa, handle), {
        cpu: { guaranteed: 0, maximum: UNIT.cpuMillicores },
        memory: { guaranteed: 0, maximum: UNIT.memoryMiB },
      });
    } finally {
      await pa.dispose();
    }
    const runs: string[] = [];
    try {
      const a = await commentOnNewTicket(page, handle, projectId, '/code-review --fake-long-turn');
      runs.push(a);
      await waitForSetupBegin(a);
      await releaseSetup(a, 'running', page);
      const b = await commentOnNewTicket(page, handle, projectId, '/code-review');
      runs.push(b);
      // At its time limit the working run gives its pod to the waiting one.
      await waitForStatus(page, a, 'queued', 150_000);
      await waitForSetupBegin(b);
      await releaseSetup(b, 'idle', page);
      await ok(await page.request.post(`/api/runs/${b}/finish`), 202, 'finish');
      await waitForStatus(page, a, 'idle', 120_000);
      await expectAgentRunOnly(a, { page, handle, projectId });
    } finally {
      for (const runId of runs) await page.request.post(`/api/runs/${runId}/cancel`).catch(() => null);
    }
  });
});

test.describe('#733 BR-20: blocked sites name their phase', () => {
  test('#733 BR-20: TC-20.6: a site blocked in both phases is one entry that names both', async () => {
    const runId = await startHeldRun(both(limited([])));
    const page = await openRunPage(runId);
    const url = e2eUrl('both');
    expectBlockedCall((await callFrom(runId, { setup: url }))['setup'], 'both.e2e.test');
    await releaseSetup(runId);
    expectBlockedCall((await callFrom(runId, { agent: url }))['agent'], 'both.e2e.test');
    await expect.poll(async () => (await runOf(world.page, runId)).blockedSiteCount, { timeout: 60_000 }).toBe(1);
    await page.reload();
    await expect(blockedSection(page)).toContainText('1 site', { timeout: 60_000 });
    await expect
      .poll(() => blockedSitesOf(page), { timeout: 60_000, intervals: [500, 1000] })
      .toEqual(['both.e2e.test, Setup, Agent run']);
  });
});

// The fake pod installs nothing: `--fake-plugin-fetch=<url>` in the prompt makes its plugin step GET that address over
// the route of the phase it runs in, and report the plugin installed only on a 200 (#743).
test.describe('#743: plugins install while the agent network stays closed', () => {
  const CLOSED_AGENT = { setup: limited(['pkg.e2e.test']), agent: NONE };
  const INSTALLED = 'agentdesk: plugin installed fetched@e2e';
  const FAILED = 'agentdesk: plugin failed fetched@e2e';

  /** The plugin step is in the setup container only, installed there, and the agent is still refused the site. */
  async function expectInstalledInSetup(runId: string): Promise<void> {
    await expect
      .poll(() => podFile(runId, 'setup-log'), { timeout: 60_000, intervals: [200, 500, 1000] })
      .toContain(INSTALLED);
    expect(await podFile(runId, 'log')).not.toContain('agentdesk: plugins begin');
    await expectNothingBlocked(runId);
    expectBlockedCall((await callFrom(runId, { agent: PKG }))['agent'], 'pkg.e2e.test');
    await expectListed(runId, ['pkg.e2e.test, Agent run']);
  }

  test('#743: with Agent run at None a run with no setup script installs its plugins under Setup', async () => {
    await setProfiles(world.runnerId, CLOSED_AGENT);
    const { runId } = await startOn('code', `--fake-plugin-fetch=${PKG}`);
    await expectInstalledInSetup(runId);
  });

  test('#743: with Agent run at Full a run with no setup script stays one container and installs there', async () => {
    await setProfiles(world.runnerId, { setup: limited([]), agent: FULL });
    // No fetch here: a pod with no locked container has no route to the fake hosts.
    const { runId } = await startOn('code', '');
    await expect
      .poll(() => podFile(runId, 'log'), { timeout: 60_000, intervals: [200, 500, 1000] })
      .toContain('agentdesk: plugins end');
    expect(await podFile(runId, 'setup-log')).toBe('');
    await expectNothingBlocked(runId);
  });

  test('#743: with a setup script the plugins install before it, and the agent installs nothing', async () => {
    const runId = await startHeldRun(CLOSED_AGENT, { flags: `--fake-plugin-fetch=${PKG}` });
    const setup = await podFile(runId, 'setup-log');
    expect(setup).toContain(INSTALLED);
    expect(setup.indexOf(INSTALLED)).toBeLessThan(setup.indexOf('agentdesk: setup begin'));
    await releaseSetup(runId);
    await expectInstalledInSetup(runId);
  });

  test('#743: with a Setup only secret the plugins stay in Agent run and a closed agent network fails them', async () => {
    const name = 'E2E_SETUP_ONLY';
    const secrets = `/api/runners/${world.runnerId}/env-secrets`;
    await ok(
      await world.page.request.post(secrets, {
        data: { name, value: `setup-only-${randomBytes(6).toString('hex')}`, mode: 'setup_only' },
      }),
      201,
      'add setup only secret',
    );
    try {
      await setProfiles(world.runnerId, CLOSED_AGENT);
      const { runId } = await startOn('code', `--fake-plugin-fetch=${PKG}`);
      expect(await podFile(runId, 'log')).toContain(FAILED);
      expect(await podFile(runId, 'setup-log')).not.toContain('agentdesk: plugins begin');
      await expectListed(runId, ['pkg.e2e.test, Agent run']);
    } finally {
      await world.page.request.delete(`${secrets}/${name}`);
    }
  });

  test('#743: a setup test installs the plugins before the script and keeps the script result', async () => {
    const runner = await testRunner(NONE);
    await setProfiles(runner.id, CLOSED_AGENT);
    await saveScript(runner.id, '# --fake-setup-hold --fake-plugin-installed=superpowers@claude-plugins-official\n');
    await world.page.goto(scriptTabUrl(runner.id));
    await world.page.getByRole('button', { name: 'Test setup' }).click();
    let id = '';
    await expect.poll(async () => (id = (await latestTest(runner.id))?.id ?? ''), { timeout: 30_000 }).not.toBe('');
    // The pod's log goes with its Job: read it while setup is held.
    await expect
      .poll(() => setupTestPodLog(id), { timeout: 90_000, intervals: [200, 500, 1000] })
      .toContain('agentdesk: setup begin');
    const log = await setupTestPodLog(id);
    expect(log).toContain('agentdesk: plugins begin');
    expect(log).toContain('agentdesk: plugins end');
    expect(log.indexOf('agentdesk: plugins end')).toBeLessThan(log.indexOf('agentdesk: setup begin'));
    await writeFile(`${FAKE_STATE_DIR}/kube/setup-test-${id}/release-setup`, '');
    await expect(world.page.getByText(/1 plugin installed/)).toBeVisible({ timeout: 90_000 });
    expect((await latestTest(runner.id))?.status).toBe('passed');
  });
});
