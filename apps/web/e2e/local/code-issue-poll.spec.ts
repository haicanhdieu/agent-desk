import { randomBytes, randomInt } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { z } from 'zod';
import { AgentDto, RuleDto } from '@agentdesk/contracts';
import {
  AMPLE_LIMITS,
  API,
  asPlatformAdmin,
  connectFake,
  createBareProject,
  createOrg,
  createProjectWith,
  inviteAndSignIn,
  mapProviderUser,
  newProviderUser,
  ok,
  postFakeComment,
  runOf,
  seedOrgLimits,
  seedProjectLimits,
  setProjectSides,
  setRunnerSize,
} from './helpers';
import { REPO_P1 } from './rbac-cast';

/*
 * BR-3 and BR-6 of the repository and board redesign design, on a repository side that polls: a command comment on an
 * issue of the repository starts a run and gets its result on that issue, with the board somewhere else (code on
 * `fake`, board on `fake-board`; this turns TC-35.1 of the multi-provider projects design round) and with no board.
 * The webhook delivery of the first case is in mixed-project.spec.ts.
 */

test.describe.configure({ timeout: 300_000 });

const TRIGGER = '/ci-run';
const RUNNER = { cpuMillicores: 500, memoryMiB: 1024 };
const BOARD_PATH = 'dev/demo';

interface Person {
  userId: string;
  page: Page;
}

const contexts: BrowserContext[] = [];
const started: string[] = [];
let platform: APIRequestContext | undefined;
let ownerPage: Page | undefined;

/** A person with `role` on the whole org, signed in on a page of their own. */
async function join(
  browser: Browser,
  pa: APIRequestContext,
  orgId: string,
  role: 'owner' | 'member',
  handle: string,
): Promise<Person> {
  const ctx = await browser.newContext();
  contexts.push(ctx);
  const page = await ctx.newPage();
  const { userId } = await inviteAndSignIn(page, pa, orgId, handle, role, { type: 'org' });
  return { userId, page };
}

/** Gives a project an agent with a credential, a runner size, ample limits and the trigger rule, so a comment can start a run. */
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

const RunList = z.object({ items: z.array(z.object({ id: z.string() })) });

async function runIds(page: Page, projectId: string): Promise<string[]> {
  const res = await page.request.get(`/api/projects/${projectId}/runs?filter=all&pageSize=100`);
  return RunList.parse(await ok(res, 200, 'run list')).items.map((r) => r.id);
}

const PostedList = z.array(z.object({ ticketRef: z.string(), body: z.string() }));

/** What the desk posted on a ticket of the code repository (`GET /dev/fake/posted`). */
async function postedOn(page: Page, ticketRef: string): Promise<string[]> {
  const res = await page.request.get(
    `/dev/fake/posted?repoPath=${encodeURIComponent(REPO_P1)}&ticketRef=${encodeURIComponent(ticketRef)}`,
  );
  return PostedList.parse(await ok(res, 200, 'posted comments')).map((c) => c.body);
}

/** A new issue on the code repository; returns its ref. */
async function addCodeIssue(page: Page, title: string): Promise<string> {
  const number = randomInt(100_000, 1_000_000_000);
  await ok(
    await page.request.post('/dev/fake/tickets', { data: { repoPath: REPO_P1, number, kind: 'issue', title } }),
    201,
    'fake issue',
  );
  return String(number);
}

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

test.afterAll(async () => {
  for (const runId of started) await ownerPage?.request.post(`/api/runs/${runId}/cancel`).catch(() => null);
  await Promise.all(contexts.map((c) => c.close().catch(() => null)));
  await platform?.dispose().catch(() => null);
});

interface World {
  owner: Person;
  member: Person;
  orgId: string;
}

/** An org with its owner and a member, ready for one project. */
async function world(browser: Browser, tag: string): Promise<World> {
  platform = await asPlatformAdmin();
  const org = await createOrg(platform, `Code issue ${tag}`, `ci-${tag}`);
  await seedOrgLimits(platform, org.id, AMPLE_LIMITS);
  const owner = await join(browser, platform, org.id, 'owner', `ci-owner-${tag}`);
  ownerPage = owner.page;
  const member = await join(browser, platform, org.id, 'member', `ci-mem-${tag}`);
  return { owner, member, orgId: org.id };
}

/** Maps the member to a new provider user on each connection; returns the one of the first. */
async function mapMember(w: World, projectId: string, connectionIds: string[]) {
  const commenters: { id: string; login: string }[] = [];
  for (const connectionId of connectionIds) {
    const { providerUserId, providerLogin } = newProviderUser();
    await mapProviderUser(w.owner.page.request, {
      projectId,
      connectionId,
      providerUserId,
      login: providerLogin,
      userId: w.member.userId,
    });
    commenters.push({ id: providerUserId, login: providerLogin });
  }
  return commenters[0] ?? { id: '', login: '' };
}

/** Comments the command on a new repository issue, checks now, and expects the run and its result on that issue. */
async function expectRunFromIssue(w: World, projectId: string, as: { id: string; login: string }): Promise<void> {
  const issue = await addCodeIssue(w.owner.page, `ci repository issue ${projectId}`);
  const posted = await postFakeComment(w.owner.page.request, {
    side: 'code',
    repoPath: REPO_P1,
    ticketRef: issue,
    body: `${TRIGGER} --fake-exit-ok`,
    authorHandle: as.login,
    authorId: as.id,
    projectId,
    deliver: 'poll',
  });
  expect(posted.outcome, 'the comment is stored for a poll').toBe('queued_for_poll');
  const polled = await w.owner.page.request.post(`/api/projects/${projectId}/connection/poll`);
  expect(polled.status(), 'Check now is accepted').toBe(202);

  await expect
    .poll(async () => (await runIds(w.owner.page, projectId)).length, { message: 'a run starts', timeout: 60_000 })
    .toBeGreaterThan(0);
  const ids = await runIds(w.owner.page, projectId);
  started.push(...ids);
  expect(ids, 'one run for one comment').toHaveLength(1);
  const run = await runOf(w.member.page, ids[0] ?? '');
  expect(run.ticket?.ref.replace(/^#/, ''), 'the run is the issue one').toBe(issue);
  expect(run.ticketSide, 'the run belongs to the repository').toBe('code');
  for (const line of [/^Agent Desk started run #\d+ /, /^Agent Desk run #\d+ finished: \*\*succeeded\*\*/]) {
    await expect
      .poll(async () => (await postedOn(w.owner.page, issue)).some((t) => line.test(t)), {
        message: `${line.source} is posted on the issue`,
        timeout: 120_000,
      })
      .toBe(true);
  }
}

test.describe('BR-6: a command on a repository issue starts a run and gets its result there, by polling', () => {
  test('BR-3, BR-6 (board elsewhere): Check now starts a run from the issue comment of a mapped member', async ({
    browser,
  }) => {
    // Given: a mixed project whose sides poll, and a member with run:create mapped on both connections.
    const tag = randomBytes(3).toString('hex');
    const w = await world(browser, tag);
    const { projectId, code, board } = await createProjectWith(w.owner.page, {
      connect: { method: 'app', account: randomInt(100_000, 999_999) },
      repo: REPO_P1,
      board: { path: BOARD_PATH, fields: { email: `ci-${tag}@board.test` } },
      triggerMode: 'polling',
      codeTriggerMode: 'polling',
    });
    await makeRunnable(w.owner.page, w.orgId, projectId);
    const onCode = await mapMember(w, projectId, [code.id, board.id]);

    await expectRunFromIssue(w, projectId, onCode);
  });

  test('BR-3, BR-6 (no board): Check now starts a run from the issue comment of a mapped member', async ({
    browser,
  }) => {
    // Given: a project with a repository only, which polls.
    const tag = randomBytes(3).toString('hex');
    const w = await world(browser, tag);
    const { projectId } = await createBareProject(w.owner.page, { codeTriggerMode: 'polling' });
    const code = await connectFake(w.owner.page, projectId, 'app', randomInt(100_000, 999_999));
    await setProjectSides(w.owner.page, projectId, { repository: { connection: code, path: REPO_P1 } });
    await makeRunnable(w.owner.page, w.orgId, projectId);
    const onCode = await mapMember(w, projectId, [code.id]);

    await expectRunFromIssue(w, projectId, onCode);
  });
});
