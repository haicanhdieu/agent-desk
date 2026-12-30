import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import {
  API,
  FAKE_STATE_DIR,
  REPO,
  commentOnNewTicket,
  lifecycleTexts,
  mappedAuthorOn,
  podInput,
  postedComments,
  runOf,
  signInAndCreateProject,
  waitForStatus,
} from './helpers';
import { buildCast, disposeCast, providerUserOf, REPO_P1 } from './rbac-cast';

/*
 * Local end-to-end for answering an agent's question from the ticket (ADR-0106).
 * The fake pod's agent goes to Needs you with the note "Fake agent is waiting". A `/reply <text>`
 * comment on the ticket resumes the run; the delivered answer is the resumed pod's RESUME_NOTE, which the fake pod writes to
 * its pane. Not covered here: TC-1.2 (the idle time cannot be shortened on the local stack), TC-8.4 and TC-8.5 (need an
 * own-only member; they are proved by `packages/core/test/intake.int.test.ts`). TC-8.3 (a viewer) uses the RBAC cast.
 */
test.describe.configure({ timeout: 240_000 });

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

const BOTH_POLLING = {
  triggerMode: 'polling',
  codeTriggerMode: 'polling',
  pollIntervalSeconds: 1800,
  codePollIntervalSeconds: 1800,
};
const BOTH_WEBHOOK = { triggerMode: 'webhook', codeTriggerMode: 'webhook' };

const podPane = (runId: string): Promise<string> =>
  readFile(`${FAKE_STATE_DIR}/kube/run-${runId}/pane`, 'utf8').catch(() => '');

/** A signed-in user, a new project, and a run that is in Needs you on a new ticket. */
async function waitingRun(page: Page) {
  const { handle, projectId } = await signInAndCreateProject(page);
  const runId = await commentOnNewTicket(page, handle, projectId, '/code-review');
  // The provider user the helper mapped to the owner: later comments on the ticket come from it too.
  const as = await mappedAuthorOn(page.request, projectId);
  await waitForStatus(page, runId, 'idle');
  const run = await runOf(page, runId);
  return {
    handle,
    as,
    projectId,
    runId,
    number: run.number,
    ticket: Number.parseInt((run.ticket?.ref ?? '').replace(/^#/, ''), 10),
  };
}

interface Post {
  projectId: string;
  repoPath?: string;
  ticket: number;
  body: string;
  author: string;
  authorId?: string;
  association?: 'OWNER' | 'MEMBER' | 'COLLABORATOR' | 'CONTRIBUTOR' | 'NONE';
  deliver?: 'webhook' | 'poll';
}

async function post(page: Page, p: Post): Promise<{ outcome: string }> {
  const res = await page.request.post('/dev/fake/comments', {
    data: {
      repoPath: p.repoPath ?? REPO,
      ticketNumber: p.ticket,
      body: p.body,
      deliver: p.deliver ?? 'webhook',
      projectId: p.projectId,
      author: p.author,
      ...(p.authorId === undefined ? {} : { authorId: p.authorId }),
      authorAssociation: p.association ?? 'OWNER',
    },
  });
  expect(res.status(), 'fake comment').toBe(201);
  return (await res.json()) as { outcome: string };
}

const cancel = (page: Page, runId: string) => page.request.post(`/api/runs/${runId}/cancel`).catch(() => null);

/** The run is still waiting and the fake pod never saw `text`. */
async function expectUnchanged(page: Page, runId: string, text: string) {
  await expect.poll(async () => (await runOf(page, runId)).status, { timeout: 5_000 }).toBe('idle');
  expect(await podInput(runId)).not.toContain(text);
  expect(await podPane(runId)).not.toContain(text);
}

test('TC-1.1: entering Needs you posts one comment quoting the question and telling how to answer', async ({
  page,
}) => {
  const r = await waitingRun(page);
  await expect
    .poll(
      async () =>
        (await postedComments(page)).filter(
          (c) =>
            c.ticketNumber === r.ticket && c.body.startsWith(`Agent Desk run #${r.number} is waiting for your answer.`),
        ).length,
      { timeout: 30_000 },
    )
    .toBe(1);
  const [comment] = (await postedComments(page)).filter((c) => c.body.includes('is waiting for your answer'));
  expect(comment?.body).toContain('> Fake agent is waiting');
  expect(comment?.body).toContain('/reply <your answer>');
  await cancel(page, r.runId);
});

test('TC-2.1 and TC-13.3: the owner answers with /reply: the agent gets the text and the run shows it was answered', async ({
  page,
}) => {
  const r = await waitingRun(page);
  const res = await post(page, {
    projectId: r.projectId,
    ticket: r.ticket,
    body: '/reply Use Postgres',
    author: r.as.providerLogin,
    authorId: r.as.providerUserId,
  });
  expect(res.outcome).toBe('reply_delivered');
  await expect.poll(() => podPane(r.runId), { timeout: 60_000 }).toContain('Use Postgres');
  await expect
    .poll(async () => lifecycleTexts(page, r.runId), { timeout: 30_000 })
    // The line names the ticket author's login (apps/worker session.activity recordTicketReply), which is the author
    // the test posted the reply as.
    .toContain(`Answered from the ticket by @${r.as.providerLogin}`);
  expect((await lifecycleTexts(page, r.runId)).join('\n')).not.toContain('Use Postgres');
  await expect
    .poll(async () => (await runOf(page, r.runId)).status, { timeout: 60_000, intervals: [100, 200] })
    .toBe('running');
  await cancel(page, r.runId);
});

test('TC-2.2: a reply that reaches intake through the poll channel only is delivered once', async ({ page }) => {
  const r = await waitingRun(page);
  await page.request.patch(`/api/projects/${r.projectId}`, {
    data: BOTH_POLLING,
  });
  try {
    const queued = await post(page, {
      projectId: r.projectId,
      ticket: r.ticket,
      body: '/reply Use Postgres',
      author: r.as.providerLogin,
      authorId: r.as.providerUserId,
      deliver: 'poll',
    });
    expect(queued.outcome).toBe('queued_for_poll');
    const polled = await page.request.post(`/api/projects/${r.projectId}/connection/poll`);
    expect(polled.ok(), 'poll now').toBe(true);
    await expect.poll(() => podPane(r.runId), { timeout: 60_000 }).toContain('Use Postgres');
    expect((await podPane(r.runId)).split('Use Postgres').length - 1).toBe(1);
  } finally {
    await page.request.patch(`/api/projects/${r.projectId}`, { data: BOTH_WEBHOOK }).catch(() => null);
    await cancel(page, r.runId);
  }
});

test('#772: /reply on a side with no automatic trigger leaves the run in Needs you', async ({ page }) => {
  const r = await waitingRun(page);
  const off = await page.request.patch(`/api/projects/${r.projectId}`, {
    data: { triggerMode: 'none', codeTriggerMode: 'none' },
  });
  expect(off.ok(), 'turn both sides off').toBe(true);
  try {
    const res = await post(page, {
      projectId: r.projectId,
      ticket: r.ticket,
      body: '/reply Off-side-marker',
      author: r.as.providerLogin,
      authorId: r.as.providerUserId,
    });
    expect(res.outcome).toBe('ignored_side_no_trigger');
    await expectUnchanged(page, r.runId, 'Off-side-marker');
  } finally {
    await page.request.patch(`/api/projects/${r.projectId}`, { data: BOTH_WEBHOOK }).catch(() => null);
    await cancel(page, r.runId);
  }
});

test('TC-3.1: the owner answers a paused run: it resumes with the text', async ({ page }) => {
  const r = await waitingRun(page);
  const stopped = await page.request.post(`/api/runs/${r.runId}/stop`);
  expect(stopped.ok(), 'stop').toBe(true);
  await waitForStatus(page, r.runId, 'paused');
  const res = await post(page, {
    projectId: r.projectId,
    ticket: r.ticket,
    body: '/reply Use Postgres',
    author: r.as.providerLogin,
    authorId: r.as.providerUserId,
  });
  expect(res.outcome).toBe('reply_delivered');
  await expect.poll(() => podPane(r.runId), { timeout: 90_000 }).toContain('Use Postgres');
  await expect
    .poll(async () => (await runOf(page, r.runId)).status, { timeout: 60_000, intervals: [100, 200] })
    .not.toBe('paused');
  await cancel(page, r.runId);
});

test('TC-4.1 and TC-4.2: a comment without /reply as its first line leaves the run in Needs you', async ({ page }) => {
  const r = await waitingRun(page);
  await post(page, {
    projectId: r.projectId,
    ticket: r.ticket,
    body: 'Use Postgres-only-marker',
    author: r.as.providerLogin,
    authorId: r.as.providerUserId,
  });
  await post(page, {
    projectId: r.projectId,
    ticket: r.ticket,
    body: 'Thanks\n/reply Use Postgres-two-line-marker',
    author: r.as.providerLogin,
    authorId: r.as.providerUserId,
  });
  await expectUnchanged(page, r.runId, 'Postgres-only-marker');
  expect(await podPane(r.runId)).not.toContain('Postgres-two-line-marker');
  await cancel(page, r.runId);
});

test('TC-8.1 and TC-8.2: a CONTRIBUTOR, a NONE and an unlinked MEMBER cannot answer', async ({ page }) => {
  const r = await waitingRun(page);
  for (const [author, association] of [
    [r.handle, 'CONTRIBUTOR'],
    [r.handle, 'NONE'],
    ['stranger-without-an-account', 'MEMBER'],
  ] as const) {
    await post(page, { projectId: r.projectId, ticket: r.ticket, body: '/reply Denied-marker', author, association });
  }
  await expectUnchanged(page, r.runId, 'Denied-marker');
  await cancel(page, r.runId);
});

test('TC-8.3: a linked MEMBER with the viewer role cannot answer', async ({ browser }) => {
  const cast = await buildCast(browser);
  try {
    const { v, o, p1, rb } = cast;
    const run = await runOf(o.page, rb);
    await post(o.page, {
      projectId: p1,
      repoPath: REPO_P1,
      ticket: Number.parseInt((run.ticket?.ref ?? '').replace(/^#/, ''), 10),
      body: '/reply Viewer-marker',
      author: providerUserOf(v).providerLogin,
      authorId: providerUserOf(v).providerUserId,
      association: 'MEMBER',
    });
    await expectUnchanged(o.page, rb, 'Viewer-marker');
  } finally {
    await disposeCast(cast);
  }
});

test('TC-11.1: the desk bot answering with /reply changes nothing', async ({ page }) => {
  const r = await waitingRun(page);
  await post(page, { projectId: r.projectId, ticket: r.ticket, body: '/reply Bot-marker', author: 'agentdesk[bot]' });
  await expectUnchanged(page, r.runId, 'Bot-marker');
  await cancel(page, r.runId);
});

test('TC-11.2: the question comment itself is not a reply: posted back as a comment it changes nothing', async ({
  page,
}) => {
  const r = await waitingRun(page);
  const isQuestion = (c: { ticketNumber: number; body: string }) =>
    c.ticketNumber === r.ticket && c.body.includes('is waiting for your answer');
  await expect.poll(async () => (await postedComments(page)).filter(isQuestion).length, { timeout: 30_000 }).toBe(1);
  const [question] = (await postedComments(page)).filter(isQuestion);
  await post(page, {
    projectId: r.projectId,
    ticket: r.ticket,
    body: question?.body ?? '',
    author: r.as.providerLogin,
    authorId: r.as.providerUserId,
  });
  await expectUnchanged(page, r.runId, 'is waiting for your answer');
  await cancel(page, r.runId);
});

test('TC-12.1: a plain comment on a paused run leaves it paused', async ({ page }) => {
  const r = await waitingRun(page);
  expect((await page.request.post(`/api/runs/${r.runId}/stop`)).ok(), 'stop').toBe(true);
  await waitForStatus(page, r.runId, 'paused');
  await post(page, {
    projectId: r.projectId,
    ticket: r.ticket,
    body: 'Use Postgres',
    author: r.as.providerLogin,
    authorId: r.as.providerUserId,
  });
  await expect.poll(async () => (await runOf(page, r.runId)).status, { timeout: 5_000 }).toBe('paused');
  await cancel(page, r.runId);
});

test('TC-14.1: hostile text and a /stop line reach the agent whole and the run is not stopped', async ({ page }) => {
  const r = await waitingRun(page);
  await post(page, {
    projectId: r.projectId,
    ticket: r.ticket,
    body: '/reply $(touch x); "quoted" \'single\'\n/stop',
    author: r.as.providerLogin,
    authorId: r.as.providerUserId,
  });
  await expect.poll(() => podPane(r.runId), { timeout: 60_000 }).toContain('$(touch x); "quoted" \'single\'');
  expect(await podPane(r.runId)).toContain('/stop');
  expect((await runOf(page, r.runId)).status).not.toBe('cancelled');
  await cancel(page, r.runId);
});

test('TC-14.2: a reply of about 20,000 characters reaches the agent from its start marker to its end marker', async ({
  page,
}) => {
  const r = await waitingRun(page);
  const body = `/reply START-MARKER\n${'0123456789 '.repeat(1790).replace(/(.{80})/g, '$1\n')}\nEND-MARKER`;
  expect(body.length).toBeLessThanOrEqual(20_000);
  await post(page, {
    projectId: r.projectId,
    ticket: r.ticket,
    body,
    author: r.as.providerLogin,
    authorId: r.as.providerUserId,
  });
  await expect.poll(() => podPane(r.runId), { timeout: 90_000 }).toContain('END-MARKER');
  expect(await podPane(r.runId)).toContain('START-MARKER');
  await cancel(page, r.runId);
});
