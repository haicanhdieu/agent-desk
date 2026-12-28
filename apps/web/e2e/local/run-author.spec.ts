import { execFileSync } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  addOthersChangeRequest,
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
  allPodLogLines,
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
 * would print (the pushed branch, the edited change request). TC-703.7 is the same line on the change request of a
 * second branch the run pushes. TC-703.8 runs the real `agentdesk-status` of the runner image in a temporary git
 * checkout, so a branch that someone else moved and a fetch brought in is not reported and its change request is not
 * written. TC-703.9 opens the change request only after its branch was reported: the lookup at the end of the log
 * finds it.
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
  /** The org's handle. */
  handle: string;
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
    return { pa, owner: owner.page, a, handle: `author-${tag}`, projectId, boardPath, boardAccount, codeAccount };
  } catch (error) {
    await Promise.all(contexts.splice(0).map((c) => c.close().catch(() => null)));
    await pa.dispose().catch(() => null);
    throw error;
  }
}

/** The identity line a run's pod logged (waits for the pod to write it). */
async function identityOf(runId: string): Promise<{ name: string; email: string }> {
  await expect
    .poll(async () => (await allPodLogLines(runId)).some((l) => l.startsWith(IDENTITY_PREFIX)), {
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

/** A starts a run from the board; its prompt makes the fake pod print the code host placeholder it holds. */
async function startCodeRun(w: World): Promise<{ runId: string; placeholder: string }> {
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
  return { runId, placeholder: placeholder ?? '' };
}

/** The run's pod opens a change request from `branch` through the broker; returns its id. */
async function openChangeRequest(
  run: { runId: string; placeholder: string },
  branch: string,
  message: string,
): Promise<string> {
  const name = `pull-${randomBytes(4).toString('hex')}`;
  await addBrokerCalls(run.runId, [
    {
      name,
      method: 'POST',
      url: fakeHostsUrl(`/scm/${REPO_P1}/pulls`),
      headers: { Authorization: `Bearer ${run.placeholder}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sourceBranch: branch, targetBranch: 'main', title: 'authorized by', message }),
    },
  ]);
  let opened: { status: number | 'error'; body: string } | undefined;
  await expect
    .poll(async () => (opened = (await brokerCalls(run.runId)).find((c) => c.name === name))?.status, {
      timeout: 90_000,
      intervals: [200, 500, 1000],
    })
    .toBe(201);
  return z.object({ id: z.string() }).parse(JSON.parse(opened?.body ?? '')).id;
}

/** The description of the change request of `branch`. */
async function descriptionOf(branch: string): Promise<string | undefined> {
  return (await fakeChangeRequests(REPO_P1)).find((c) => c.sourceBranch === branch)?.message;
}

const STATUS_SCRIPT = fileURLToPath(new URL('../../../../images/runner/agentdesk-status.mjs', import.meta.url));

/**
 * The branches the runner's real `agentdesk-status` reports for a checkout where `fetched` (there at clone time) was
 * moved by someone else and brought in by `git fetch`, and `pushed` was pushed from the checkout. The fake pod runs no
 * git, so the script runs here, on a temporary remote.
 */
async function branchesTheRunnerReports(fetched: string, pushed: string): Promise<string[]> {
  const root = await mkdtemp(join(tmpdir(), 'agentdesk-e2e-git-'));
  try {
    const env = { PATH: process.env['PATH'], GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const git = (dir: string, ...args: string[]): string =>
      execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', ...args], {
        cwd: join(root, dir),
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    git('.', 'init', '-q', '--bare', 'remote.git');
    git('.', 'clone', '-q', 'remote.git', 'colleague');
    git('colleague', 'commit', '-q', '--allow-empty', '-m', 'first');
    git('colleague', 'push', '-q', 'origin', 'HEAD:refs/heads/main', `HEAD:refs/heads/${fetched}`);
    git('.', 'clone', '-q', '-b', 'main', 'remote.git', 'run');
    // What the entrypoint records right after the clone: "<sha> <branch>" for every origin branch.
    const sha = git('run', 'rev-parse', 'HEAD');
    await writeFile(join(root, 'branches-baseline'), `${sha} main\n${sha} ${fetched}\n`);
    git('colleague', 'commit', '-q', '--allow-empty', '-m', 'theirs');
    git('colleague', 'push', '-q', 'origin', `HEAD:refs/heads/${fetched}`);
    git('run', 'fetch', '-q', 'origin');
    expect(git('run', 'rev-parse', `refs/remotes/origin/${fetched}`), 'the fetch moved the branch').not.toBe(sha);
    git('run', 'commit', '-q', '--allow-empty', '-m', 'mine');
    git('run', 'push', '-q', 'origin', `HEAD:refs/heads/${pushed}`);
    execFileSync(process.execPath, [STATUS_SCRIPT, 'done', 'pushed'], {
      cwd: join(root, 'run'),
      env: { ...env, AGENTDESK_STATE_DIR: root },
      stdio: 'ignore',
    });
    const State = z.object({ declared: z.object({ pushedBranches: z.array(z.string()) }) });
    return State.parse(JSON.parse(await readFile(join(root, 'state.json'), 'utf8'))).declared.pushedBranches;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/*
 * TC-714.5 runs only on a stack that collects no links (`RUN_CREDENTIAL_BROKER=off scripts/runner-stack.sh up`, then
 * `E2E_BROKER_OFF=1`): with the broker on, the fake stack always collects them and ignores what the pod reports.
 */
test.describe('change requests of a run whose links are not collected', () => {
  test.skip(process.env['E2E_BROKER_OFF'] !== '1', 'needs a stack with RUN_CREDENTIAL_BROKER=off');

  test('TC-714.5: a reported link shows on the run only when the desk account created the change request', async ({
    browser,
  }) => {
    world = await buildWorld(browser, { mapCode: true });
    const w = world;
    const { runId } = await postFakeComment(w.owner.request, {
      side: 'board',
      repoPath: w.boardPath,
      ticketRef: await addFakeBoardTicket(w.owner, w.boardPath),
      body: TRIGGER,
      authorHandle: w.boardAccount.providerLogin,
      authorId: w.boardAccount.providerUserId,
      projectId: w.projectId,
      deliver: 'webhook',
    }).then((r) => ({ runId: r.runId ?? '' }));
    expect(runId).not.toBe('');
    started.push(runId);
    await waitForStatus(w.a.page, runId, 'idle', 90_000);

    const tag = randomBytes(4).toString('hex');
    const theirs = await addOthersChangeRequest(REPO_P1, `e2e/theirs-${tag}`);
    const own = await addOthersChangeRequest(REPO_P1, `e2e/own-${tag}`, BOT);
    const linkOf = (id: string): string => fakeHostsUrl(`/fake/${REPO_P1}/pulls/${id}`);
    // The fake pod runs no runner hook: the spec appends the line it would print.
    const created = Buffer.from(JSON.stringify([linkOf(theirs), linkOf(own)])).toString('base64');
    await appendFile(`${FAKE_STATE_DIR}/kube/run-${runId}/log`, `agentdesk: change-request-created ${created}\n`);

    await expect
      .poll(async () => (await runOf(w.owner, runId)).changeRequests.map((c) => c.url), { timeout: 60_000 })
      .toEqual([linkOf(own)]);
    const run = await runOf(w.owner, runId);
    await w.owner.goto(`/o/${w.handle}/p/${w.projectId}/runs/${run.number}`);
    await expect(w.owner.locator(`a[href="${linkOf(own)}"]`).first()).toBeVisible();
  });
});

test.describe('the Authorized by line', () => {
  test('TC-703.6: a change request the run opens ends with one Authorized by line naming the run owner, also after an edit that removed it', async ({
    browser,
  }) => {
    world = await buildWorld(browser, { mapCode: true });
    const w = world;
    const login = w.codeAccount?.providerLogin ?? '';
    expect(login, 'A has a code mapping').not.toBe('');

    const run = await startCodeRun(w);
    const { runId } = run;

    // The pod opens a change request, with a line of its own that names someone else.
    const branch = `e2e/authorized-${randomBytes(4).toString('hex')}`;
    const id = await openChangeRequest(run, branch, 'Fixes it.\n\nAuthorized by `mallory`');

    const description = (): Promise<string | undefined> => descriptionOf(branch);
    const line = `Authorized by \`${login}\``;

    await reportPushedBranches(runId, [branch]);
    await expect.poll(description, { timeout: 60_000 }).toBe(`Fixes it.\n\n${line}`);

    // An edit removes the line; the runner reports the edited change request.
    await editChangeRequest(REPO_P1, branch, 'Rewritten without the line.');
    const edited = Buffer.from(JSON.stringify([id])).toString('base64');
    await appendFile(`${FAKE_STATE_DIR}/kube/run-${runId}/log`, `agentdesk: change-request ${edited}\n`);
    await expect.poll(description, { timeout: 60_000 }).toBe(`Rewritten without the line.\n\n${line}`);
  });

  test('TC-703.7: a second branch the run pushes gets the Authorized by line on its change request, naming the run owner', async ({
    browser,
  }) => {
    world = await buildWorld(browser, { mapCode: true });
    const w = world;
    const login = w.codeAccount?.providerLogin ?? '';
    expect(login, 'A has a code mapping').not.toBe('');
    const line = `Authorized by \`${login}\``;
    const run = await startCodeRun(w);
    const tag = randomBytes(4).toString('hex');
    const firstBranch = `e2e/first-${tag}`;
    const secondBranch = `e2e/second-${tag}`;
    const firstExpected = `First change.\n\n${line}`;

    await openChangeRequest(run, firstBranch, 'First change.');
    await reportPushedBranches(run.runId, [firstBranch]);
    await expect.poll(() => descriptionOf(firstBranch), { timeout: 60_000 }).toBe(firstExpected);

    // Later the run pushes another branch; the runner then lists both.
    await openChangeRequest(run, secondBranch, 'Second change.');
    await reportPushedBranches(run.runId, [firstBranch, secondBranch]);
    await expect.poll(() => descriptionOf(secondBranch), { timeout: 60_000 }).toBe(`Second change.\n\n${line}`);
    expect(await descriptionOf(firstBranch), 'the first change request keeps one line').toBe(firstExpected);
  });

  test('TC-703.8: a branch a git fetch brought in, not pushed by the run, keeps its change request description as it was', async ({
    browser,
  }) => {
    world = await buildWorld(browser, { mapCode: true });
    const w = world;
    const login = w.codeAccount?.providerLogin ?? '';
    expect(login, 'A has a code mapping').not.toBe('');
    const run = await startCodeRun(w);
    // The fetched branch sorts first: had it been reported, it would be written before the run's own branch.
    const tag = randomBytes(4).toString('hex');
    const theirs = `e2e/a-theirs-${tag}`;
    const mine = `e2e/b-mine-${tag}`;
    const before = 'Their work.\n\nAuthorized by `carol`';
    await openChangeRequest(run, theirs, before);
    await openChangeRequest(run, mine, 'My work.');

    const reported = await branchesTheRunnerReports(theirs, mine);
    expect(reported, 'the runner reports only the pushed branch').toEqual([mine]);
    await reportPushedBranches(run.runId, reported);

    // The run's own change request has the line, so the report was handled.
    await expect.poll(() => descriptionOf(mine), { timeout: 60_000 }).toBe(`My work.\n\nAuthorized by \`${login}\``);
    expect(await descriptionOf(theirs), 'the fetched branch is not written').toBe(before);
  });

  test('TC-703.9: a change request opened after several reports of its branch gets the line when the run ends', async ({
    browser,
  }) => {
    world = await buildWorld(browser, { mapCode: true });
    const w = world;
    const login = w.codeAccount?.providerLogin ?? '';
    expect(login, 'A has a code mapping').not.toBe('');

    const run = await startCodeRun(w);
    const branch = `e2e/authorized-late-${randomBytes(4).toString('hex')}`;
    for (let i = 0; i < 4; i++) await reportPushedBranches(run.runId, [branch]);
    // The status change after the reports shows that the worker has handled them.
    await appendFile(`${FAKE_STATE_DIR}/kube/run-${run.runId}/log`, 'agentdesk: state working\n');
    await waitForStatus(w.a.page, run.runId, 'running', 60_000);

    await openChangeRequest(run, branch, 'Opened late.');
    expect(await descriptionOf(branch), 'no line before the run ends').toBe('Opened late.');
    // Opened through the broker, so it is linked to the run whatever the pushed branch reports do.
    await expect.poll(async () => (await runOf(w.a.page, run.runId)).changeRequest, { timeout: 60_000 }).not.toBeNull();

    // The pod ends, and with it the log.
    await writeFile(`${FAKE_STATE_DIR}/kube/run-${run.runId}/kill`, '');
    await expect
      .poll(() => descriptionOf(branch), { timeout: 60_000 })
      .toBe(`Opened late.\n\nAuthorized by \`${login}\``);
  });
});
