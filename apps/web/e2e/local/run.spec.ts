import { randomInt } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { z } from 'zod';
import { AccessDto, RunDto, RunLogResponse } from '@agentdesk/contracts';
import {
  API,
  CommentResult,
  FAKE_STATE_DIR,
  REPO,
  asPlatformAdmin,
  mapProviderUser,
  newProviderUser,
  ok,
  platformOrgIdBySlug,
  postFakeComment,
  seedProjectLimits,
  setAutoResumeMax,
  setRunnerSize,
  signInAndCreateProject,
  listConnections,
  runHeader,
} from './helpers';

/*
 * Real localhost end-to-end: the Vite dev server (proxy to the API on :3000) and the stack from `pnpm dev` at the repo
 * root with KUBE_MODE=fake, PROVIDER_PLUGINS naming the fake plugins and AUTH_DEV_LOGIN=true. Each flow gets a new owner: the platform admin
 * (`admin@dev.local`, seeded by the local stack start) creates an org whose slug is the handle (`e2e-<rand>`) and invites the
 * handle as owner, then dev login signs the handle in and accepts the invitation. Nothing is shared with another user's
 * org, so it can run against a stack someone is using.
 *
 * The fake board (`dev/demo`) is shared by every org on the machine, so the ticket gets a random number.
 */

// Queued → idle takes a few seconds with the fake pod; each turn ends 2 s after input.
test.describe.configure({ timeout: 180_000 });

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

/** A provider user on the fake provider: the login a comment shows and the id the mapping is keyed by. */
interface Commenter {
  login: string;
  id: string;
}

/**
 * Signs in as a new owner, creates the project (the wizard connects one fake connection, for code and board), and maps
 * the owner to a new provider user on that connection: a comment starts a run only as a mapped provider user.
 */
async function signInMapped(page: Page): Promise<{ handle: string; projectId: string; as: Commenter }> {
  const { handle, projectId } = await signInAndCreateProject(page);
  const connection = (await listConnections(page, projectId)).find((c) => c.provider === 'fake');
  if (!connection) throw new Error('the wizard left no fake connection');
  const access = AccessDto.parse(await ok(await page.request.get('/api/me/access'), 200, 'me access'));
  const { providerUserId, providerLogin } = newProviderUser();
  await mapProviderUser(page.request, {
    projectId,
    connectionId: connection.id,
    providerUserId,
    login: providerLogin,
    userId: access.userId,
  });
  return { handle, projectId, as: { login: providerLogin, id: providerUserId } };
}

/** A new pull request on the fake repo; returns its number. */
async function newTicket(page: Page, handle: string): Promise<number> {
  const ticketNumber = randomInt(100_000, 1_000_000_000);
  await ok(
    await page.request.post('/dev/fake/tickets', {
      data: { repoPath: REPO, number: ticketNumber, kind: 'pr', title: `e2e ${handle}` },
    }),
    201,
    'fake ticket',
  );
  return ticketNumber;
}

/** `body` as `as` on the ticket, delivered as a webhook. */
async function commentOn(
  page: Page,
  projectId: string,
  ticketNumber: number,
  body: string,
  as: Commenter,
): Promise<z.infer<typeof CommentResult>> {
  return postFakeComment(page.request, {
    side: 'code',
    repoPath: REPO,
    ticketRef: String(ticketNumber),
    body,
    authorHandle: as.login,
    authorId: as.id,
    projectId,
  });
}

/** A new ticket and `body` on it as `as`: the run it starts. */
async function commentOnNewTicket(
  page: Page,
  handle: string,
  projectId: string,
  body: string,
  as: Commenter,
): Promise<string> {
  const comment = await commentOn(page, projectId, await newTicket(page, handle), body, as);
  expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();
  return comment.runId ?? '';
}

test('a comment on the fake board becomes a live run: idle, terminal echo, finish, read-only scrollback', async ({
  page,
}) => {
  const consoleErrors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(e.message));
  // No network in tests: the web fonts that index.html asks for are answered here, empty.
  await page.route('https://fonts.googleapis.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/css', body: '' }),
  );
  await page.route('https://fonts.gstatic.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'font/woff2', body: '' }),
  );

  const { handle, projectId, as } = await signInMapped(page);

  // A pull request on the fake board, and `/code-review` on it delivered as a webhook by the mapped owner.
  const comment = await commentOn(page, projectId, await newTicket(page, handle), '/code-review', as);
  expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();

  // The run shows up in the open list without a reload (project event stream).
  const runLink = page.getByRole('link', { name: 'Run 1', exact: true });
  await expect(runLink).toBeVisible({ timeout: 30_000 });
  await runLink.click();

  const header = runHeader(page);
  const status = (label: string) => header.getByText(label, { exact: true });
  await expect(status('Needs you')).toBeVisible({ timeout: 60_000 });

  // The terminal attaches to the fake pod: its banner, then a typed line echoes back.
  const terminal = page.getByRole('group', { name: 'Claude Code terminal' });
  await expect(terminal).toContainText('Fake Claude Code', { timeout: 15_000 });
  await terminal.click();
  await page.keyboard.type('ok');
  await page.keyboard.press('Enter');
  await expect(terminal).toContainText(/\bok\b/);

  // The typed line starts a second turn in the pod; Finish is a 409 unless the run is idle, and "Needs you" may still be
  // the pre-turn status. The browser may never see `running` (the API signals `resumed` only when it knows the run is
  // idle, re-reading that at most every 5 s, and the turn is 2 s), so wait for proof the turn ended: a second
  // `agent_state` lifecycle event with state `needs_input` in the run log with the run idle.
  const runId = comment.runId ?? '';
  await expect
    .poll(
      async () => {
        const log = RunLogResponse.parse(await ok(await page.request.get(`/api/runs/${runId}/log`), 200, 'run log'));
        const turns = log.items.filter(
          (e) => e.type === 'lifecycle' && e.payload['kind'] === 'agent_state' && e.payload['state'] === 'needs_input',
        ).length;
        const run = RunDto.parse(await ok(await page.request.get(`/api/runs/${runId}`), 200, 'run'));
        return `${turns >= 2 ? 'second turn finished' : `${turns} turn(s)`}, ${run.status}`;
      },
      { timeout: 30_000 },
    )
    .toBe('second turn finished, idle');
  await expect(status('Needs you')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('region', { name: 'Terminal' }).getByRole('button', { name: 'Finish run' }).click();
  await expect(status('Succeeded')).toBeVisible({ timeout: 30_000 });

  // With no live pod the saved conversation stays as the read-only Transcript.
  const view = page.getByRole('region', { name: 'Transcript' });
  await expect(view.getByRole('tab', { name: 'Transcript', selected: true })).toBeVisible();
  await expect(view.getByText(/^Ended, read-only/)).toBeVisible();
  await expect(view.getByRole('log', { name: 'Transcript of the agent conversation' })).toContainText(
    'Fake agent reply',
    { timeout: 15_000 },
  );

  expect(consoleErrors).toEqual([]);
});

test('a --fake-done run shows Done and Finish closes it as succeeded', async ({ page }) => {
  const { handle, projectId, as } = await signInMapped(page);
  await commentOnNewTicket(page, handle, projectId, '/code-review --fake-done', as);

  const runLink = page.getByRole('link', { name: 'Run 1', exact: true });
  await expect(runLink).toBeVisible({ timeout: 30_000 });
  await runLink.click();

  // The fake pod declares `done` at the end of its first turn: the Done status and its banner, not Needs you.
  const header = runHeader(page);
  await expect(header.getByText('Done', { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(header.getByText('Needs you', { exact: true })).toHaveCount(0);
  await expect(page.getByText('The agent says the task is done')).toBeVisible();

  await page.getByRole('region', { name: 'Terminal' }).getByRole('button', { name: 'Finish run' }).click();
  await expect(header.getByText('Succeeded', { exact: true })).toBeVisible({ timeout: 30_000 });
});

test('a --fake-fail run pauses with "agent crashed (exit code 3)" and offers Resume', async ({ page }) => {
  const { handle, projectId, as } = await signInMapped(page);
  await setAutoResumeMax(page, projectId, 0);
  const runId = await commentOnNewTicket(page, handle, projectId, '/code-review --fake-fail', as);
  const number = RunDto.parse(await ok(await page.request.get(`/api/runs/${runId}`), 200, 'run')).number;

  // The fake agent exits 3 after its first turn: the run parks as paused with the reason, not as failed.
  await expect
    .poll(async () => RunDto.parse(await ok(await page.request.get(`/api/runs/${runId}`), 200, 'run')).status, {
      timeout: 60_000,
    })
    .toBe('paused');
  const run = RunDto.parse(await ok(await page.request.get(`/api/runs/${runId}`), 200, 'run'));
  expect(run.pauseReason).toBe('agent_crashed');

  await page.goto(`/o/${handle}/p/${projectId}/runs/${number}`);
  await expect(runHeader(page).getByText('Paused', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Paused: agent crashed (exit code 3)')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible();

  await ok(await page.request.post(`/api/runs/${runId}/cancel`), 202, 'cancel').catch(() => null);
});

/*
 * Pause and resume (ADR 0108). Needs a stack whose worker has a short idle time, which would break the tests above (a
 * pod would be stopped between idle and attach), so it only runs when asked:
 *
 *   RUN_IDLE_END_SECONDS=5 devbox run dev-bg   # then
 *   E2E_IDLE_END_SECONDS=5 devbox run e2e-local
 *
 * The run page is not opened while waiting for the pause: attaching a terminal stops the idle timer. The stale-terminal
 * test below also wants short attach leases (a terminal that never closes cleanly is dropped after the lease time):
 *
 *   RUN_IDLE_END_SECONDS=5 RUN_LEASE_TTL_SECONDS=4 TERMINAL_LEASE_INTERVAL_MS=1000 devbox run dev-bg
 */
const IDLE_END_SECONDS = Number.parseInt(process.env['E2E_IDLE_END_SECONDS'] ?? '', 10);

test.describe('pause and resume', () => {
  test.skip(
    !Number.isFinite(IDLE_END_SECONDS),
    'set E2E_IDLE_END_SECONDS to the stack worker RUN_IDLE_END_SECONDS (see the comment above)',
  );

  async function statusOf(page: Page, runId: string): Promise<string> {
    return RunDto.parse(await ok(await page.request.get(`/api/runs/${runId}`), 200, 'run')).status;
  }

  test('an idle run pauses, frees its slot for a queued run, and resumes with its conversation', async ({ page }) => {
    const waitMs = (IDLE_END_SECONDS + 60) * 1000;
    const { handle, projectId, as } = await signInMapped(page);

    // One slot, so the second run queues behind the first.
    const pa = await asPlatformAdmin();
    try {
      const orgId = await platformOrgIdBySlug(pa, handle);
      await setRunnerSize(page.request, projectId, { cpuMillicores: 500, memoryMiB: 1024 });
      await seedProjectLimits(page.request, orgId, projectId, {
        cpu: { guaranteed: 0, maximum: 500 },
        memory: { guaranteed: 0, maximum: 1024 },
      });
    } finally {
      await pa.dispose();
    }
    const first = await commentOnNewTicket(page, handle, projectId, '/code-review', as);
    const second = await commentOnNewTicket(page, handle, projectId, '/code-review', as);
    await expect.poll(() => statusOf(page, second), { timeout: 30_000 }).toBe('queued');

    // The first run asks its question (needs you), nobody attaches, and the idle time stops its pod.
    await expect.poll(() => statusOf(page, first), { timeout: waitMs }).toBe('paused');
    expect(existsSync(`${FAKE_STATE_DIR}/kube/run-${first}`), 'the paused run still has a pod').toBe(false);

    // Its slot went to the queued run.
    await expect.poll(() => statusOf(page, second), { timeout: waitMs }).not.toBe('queued');

    // Resume it from the run page. It queues behind the second run until that one pauses too.
    const firstNumber = RunDto.parse(await ok(await page.request.get(`/api/runs/${first}`), 200, 'run')).number;
    await page.goto(`/o/${handle}/p/${projectId}/runs/${firstNumber}`);
    const header = runHeader(page);
    await expect(header.getByText('Paused', { exact: true })).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Resume' }).click();
    await expect(header.getByText('Needs you', { exact: true })).toBeVisible({ timeout: waitMs });

    // The resumed pod shows the earlier conversation (it only exists on the volume), and takes an answer.
    const terminal = page.getByRole('group', { name: 'Claude Code terminal' });
    await expect(terminal).toContainText('Fake Claude Code', { timeout: 15_000 });
    await terminal.click();
    await page.keyboard.type('answer');
    await page.keyboard.press('Enter');
    await expect(terminal).toContainText(/\banswer\b/);

    // The answer starts a new turn that ends needs_input again (the second one in the run's log).
    await expect
      .poll(
        async () => {
          const log = RunLogResponse.parse(await ok(await page.request.get(`/api/runs/${first}/log`), 200, 'run log'));
          return log.items.filter(
            (e) =>
              e.type === 'lifecycle' && e.payload['kind'] === 'agent_state' && e.payload['state'] === 'needs_input',
          ).length;
        },
        { timeout: 30_000 },
      )
      .toBeGreaterThanOrEqual(2);
    await expect(header.getByText('Needs you', { exact: true })).toBeVisible({ timeout: 15_000 });

    // Clean up so the pods do not outlive the test.
    await ok(await page.request.post(`/api/runs/${first}/cancel`), 202, 'cancel first').catch(() => null);
    await ok(await page.request.post(`/api/runs/${second}/cancel`), 202, 'cancel second').catch(() => null);
  });

  test('a run whose terminal tab was killed still pauses on idle, and resumes with an answer', async ({
    page,
    context,
  }) => {
    const { handle, projectId, as } = await signInMapped(page);
    const runId = await commentOnNewTicket(page, handle, projectId, '/code-review', as);
    const number = RunDto.parse(await ok(await page.request.get(`/api/runs/${runId}`), 200, 'run')).number;
    await expect.poll(() => statusOf(page, runId), { timeout: 60_000 }).toBe('idle');

    // Attach a terminal from a second tab, then kill the tab without leaving the page (no clean close of its socket).
    const tab = await context.newPage();
    await tab.goto(`/o/${handle}/p/${projectId}/runs/${number}`);
    await expect(tab.getByRole('group', { name: 'Claude Code terminal' })).toContainText('Fake Claude Code', {
      timeout: 15_000,
    });
    await tab.close({ runBeforeUnload: false });

    // The dead terminal must not hold the idle timer: the run pauses after the idle time (plus the lease time).
    await expect.poll(() => statusOf(page, runId), { timeout: (IDLE_END_SECONDS + 60) * 1000 }).toBe('paused');
    expect(existsSync(`${FAKE_STATE_DIR}/kube/run-${runId}`), 'the paused run still has a pod').toBe(false);

    await page.goto(`/o/${handle}/p/${projectId}/runs/${number}`);
    const header = runHeader(page);
    await expect(header.getByText('Paused', { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Paused: waiting for your answer.')).toBeVisible();
    await expect(page.getByText(/Paused .*, after .* with nobody attached/)).toBeVisible();

    // Resume, answer, and the answer starts a new turn.
    await page.getByRole('button', { name: 'Resume' }).click();
    await expect(header.getByText('Needs you', { exact: true })).toBeVisible({ timeout: 60_000 });
    const terminal = page.getByRole('group', { name: 'Claude Code terminal' });
    await expect(terminal).toContainText('Fake Claude Code', { timeout: 15_000 });
    await terminal.click();
    await page.keyboard.type('answer');
    await page.keyboard.press('Enter');
    await expect(terminal).toContainText(/\banswer\b/);
    await expect
      .poll(
        async () => {
          const log = RunLogResponse.parse(await ok(await page.request.get(`/api/runs/${runId}/log`), 200, 'run log'));
          return log.items.filter(
            (e) =>
              e.type === 'lifecycle' && e.payload['kind'] === 'agent_state' && e.payload['state'] === 'needs_input',
          ).length;
        },
        { timeout: 30_000 },
      )
      .toBeGreaterThanOrEqual(2);

    await ok(await page.request.post(`/api/runs/${runId}/cancel`), 202, 'cancel').catch(() => null);
  });
});

/*
 * Run identity (BR-19: TC-19.1 and TC-19.4 here; TC-19.2 in mixed-project.spec.ts, where the code and the board are two
 * connections). The fake pod runs no git and no `gh`, so there is no fake repo to read a commit author or a PR body
 * from. What this proves is that the run owner, never the comment author, reaches the pod as its git identity (the pod's
 * log line `agentdesk: git identity <name> <email>`, read from the fake cluster's state dir); the real entrypoint, commit
 * hook and `gh` wrapper are proven with real git and a stub `gh` in images/runner/test (entrypoint, commit-trailer and
 * gh-authorized-by tests). Needs the stack's state dir: E2E_FAKE_STATE_DIR when it is not the default.
 *
 * Not proved here: TC-19.3 (an owner with neither a usable mapping nor a usable name and email gets the bot). A dev
 * login always gives the user a valid name and email and `/auth/update-user` is not an allowed path, so the stack cannot
 * make them unusable. The lowest layer that proves it is packages/core/test/run-author.test.ts (resolveRunAuthor). A
 * bot comment's follow-up run keeps the owner's identity (BR-34): proved in run-author.spec.ts, not here.
 */
test.describe('run identity', () => {
  /** The pod's stdout so far (the fake cluster keeps it in the run's pod dir while the pod exists). */
  async function podLog(runId: string): Promise<string> {
    // A two-phase pod writes its prepare lines (the git identity among them) to setup-log, the agent phase to log.
    const read = (name: string) => readFile(`${FAKE_STATE_DIR}/kube/run-${runId}/${name}`, 'utf8').catch(() => '');
    return `${await read('setup-log')}${await read('log')}`;
  }
  const identityLine = (log: string) => log.split('\n').find((l) => l.startsWith('agentdesk: git identity '));

  test('TC-19.1: a run is committed as the owner’s mapped provider identity', async ({ page }) => {
    const { handle, projectId, as } = await signInMapped(page);

    // The owner is mapped on the code connection: the provider's identity for that login is the git identity.
    const runId = await commentOnNewTicket(page, handle, projectId, '/code-review', as);
    await expect
      .poll(async () => identityLine(await podLog(runId)), { timeout: 60_000 })
      .toBe(`agentdesk: git identity ${as.login} ${as.login}@users.noreply.fake.invalid`);
    expect(await podLog(runId)).not.toContain('agentdesk[bot]');
    await ok(await page.request.post(`/api/runs/${runId}/cancel`), 202, 'cancel').catch(() => null);
  });

  test('TC-19.4: an outside person commenting on the pull request is never the commit author; the owner is', async ({
    page,
  }) => {
    const { handle, projectId, as } = await signInMapped(page);
    const outsider = newProviderUser();
    const ticket = await newTicket(page, handle);

    // The outside person comments the command first: nobody maps their account, so no run starts.
    const refused = await commentOn(page, projectId, ticket, '/code-review', {
      login: outsider.providerLogin,
      id: outsider.providerUserId,
    });
    expect(refused.runId, `outside comment outcome ${refused.outcome}`).toBeUndefined();

    // The owner comments the same command on the same pull request: the run starts, owned by them.
    const started = await commentOn(page, projectId, ticket, '/code-review', as);
    expect(started.runId, `owner comment outcome ${started.outcome}`).toBeTruthy();
    const runId = started.runId ?? '';
    await expect
      .poll(async () => identityLine(await podLog(runId)), { timeout: 60_000 })
      .toBe(`agentdesk: git identity ${as.login} ${as.login}@users.noreply.fake.invalid`);
    expect(await podLog(runId), 'the outside login is not in the pod log').not.toContain(outsider.providerLogin);
    await ok(await page.request.post(`/api/runs/${runId}/cancel`), 202, 'cancel').catch(() => null);
  });
});

/*
 * Cluster outage (ADR 0108). The fake cluster refuses every call while `<state dir>/kube/.outage` exists. Start the
 * stack with a short reconnect window, then run with the same value:
 *
 *   RUN_RECONNECT_WINDOW_SECONDS=20 devbox run dev-bg   # then
 *   E2E_RECONNECT_WINDOW_SECONDS=20 pnpm --filter @agentdesk/web exec playwright test e2e/local/run.spec.ts -g "cluster outage"
 *
 * Run only these (`-g`), on a stack of their own: the outage is global to the fake cluster, so any other run on that
 * stack (other e2e tests run in parallel workers, or your own runs) loses contact too and parks once the short window
 * ends. Never combine them with the full `e2e-local`.
 */
const RECONNECT_WINDOW_SECONDS = Number.parseInt(process.env['E2E_RECONNECT_WINDOW_SECONDS'] ?? '', 10);
const OUTAGE_FILE = `${FAKE_STATE_DIR}/kube/.outage`;

test.describe('cluster outage', () => {
  // The outage switch is one file for the whole fake cluster: the two tests must not overlap each other.
  test.describe.configure({ mode: 'serial' });
  test.skip(
    !Number.isFinite(RECONNECT_WINDOW_SECONDS),
    'set E2E_RECONNECT_WINDOW_SECONDS to the stack worker RUN_RECONNECT_WINDOW_SECONDS (see the comment above)',
  );

  async function runOf(page: Page, runId: string): Promise<RunDto> {
    return RunDto.parse(await ok(await page.request.get(`/api/runs/${runId}`), 200, 'run'));
  }

  async function lifecycleKinds(page: Page, runId: string): Promise<string[]> {
    const log = RunLogResponse.parse(await ok(await page.request.get(`/api/runs/${runId}/log`), 200, 'run log'));
    return log.items.flatMap((e) => (e.type === 'lifecycle' ? [String(e.payload['kind'])] : []));
  }

  test('a short cluster outage mid-run does not fail the run: the timeline shows lost and restored contact', async ({
    page,
  }) => {
    const { handle, projectId, as } = await signInMapped(page);
    const runId = await commentOnNewTicket(page, handle, projectId, '/code-review', as);
    await expect.poll(async () => (await runOf(page, runId)).status, { timeout: 60_000 }).toBe('idle');

    try {
      await mkdir(`${FAKE_STATE_DIR}/kube`, { recursive: true });
      await writeFile(OUTAGE_FILE, '');
      await expect.poll(() => lifecycleKinds(page, runId), { timeout: 60_000 }).toContain('contact_lost');
    } finally {
      await rm(OUTAGE_FILE, { force: true });
    }
    await expect.poll(() => lifecycleKinds(page, runId), { timeout: 60_000 }).toContain('contact_restored');

    expect((await runOf(page, runId)).status).toBe('idle');
    expect(existsSync(`${FAKE_STATE_DIR}/kube/run-${runId}`), 'the run still has its pod').toBe(true);

    await ok(await page.request.post(`/api/runs/${runId}/cancel`), 202, 'cancel').catch(() => null);
  });

  test('an outage longer than the window parks the run with its work kept and it can be resumed', async ({ page }) => {
    const { handle, projectId, as } = await signInMapped(page);
    await setAutoResumeMax(page, projectId, 0);
    const runId = await commentOnNewTicket(page, handle, projectId, '/code-review', as);
    const number = (await runOf(page, runId)).number;
    await expect.poll(async () => (await runOf(page, runId)).status, { timeout: 60_000 }).toBe('idle');

    try {
      await mkdir(`${FAKE_STATE_DIR}/kube`, { recursive: true });
      await writeFile(OUTAGE_FILE, '');
      await expect.poll(() => lifecycleKinds(page, runId), { timeout: 60_000 }).toContain('contact_lost');
      await page.waitForTimeout((RECONNECT_WINDOW_SECONDS + 5) * 1000);
    } finally {
      await rm(OUTAGE_FILE, { force: true });
    }

    await expect.poll(async () => (await runOf(page, runId)).status, { timeout: 90_000 }).toBe('paused');
    expect((await runOf(page, runId)).pauseReason).toBe('pod_lost');
    await expect.poll(() => existsSync(`${FAKE_STATE_DIR}/kube/run-${runId}`), { timeout: 30_000 }).toBe(false);

    await page.goto(`/o/${handle}/p/${projectId}/runs/${number}`);
    const header = runHeader(page);
    await expect(header.getByText('Paused', { exact: true })).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Resume' }).click();
    await expect(header.getByText('Needs you', { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole('group', { name: 'Claude Code terminal' })).toContainText('Fake Claude Code', {
      timeout: 15_000,
    });

    await ok(await page.request.post(`/api/runs/${runId}/cancel`), 202, 'cancel').catch(() => null);
  });
});
