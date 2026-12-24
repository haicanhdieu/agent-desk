import { randomInt } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { API, defaultRunnerId, ok, podLogLines, postFakeComment, runOf, runHeader, waitForStatus } from './helpers';
import { REPO_P1, buildCast, disposeCast, providerUserOf, type Cast } from './rbac-cast';

/*
 * Local end-to-end for the Forbidden org setting against Exposed runner secrets (ADR-0107: BR-19 TC-19.1 to TC-19.3,
 * BR-27 TC-27.1, TC-27.2). The worker refuses a run start or a resume before any Job when the policy is `forbidden` and
 * the runner still holds an Exposed secret. The cast of rbac-cast.ts gives the owner O; every Given (the policy, the
 * secrets) goes over the API as the owner, the Steps go through a run started by O's trigger comment and the run page.
 */

test.describe.configure({ timeout: 300_000, mode: 'serial' });

let cast: Cast;
let runnerId: string;
const runs: string[] = [];

test.beforeAll(async ({ browser, request }) => {
  test.setTimeout(600_000);
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`scripts/runner-stack.sh up\``).toBe(true);
  cast = await buildCast(browser);
  runnerId = await defaultRunnerId(cast.o.api, cast.p1);
});

test.afterAll(async () => {
  if (cast) await disposeCast(cast);
});

const DB = 'E2E_DB_PASS';
const GW = 'GW';
const SETUP = 'E2E_SETUP_TOKEN';
const DB_VALUE = 'test-dbpass-not-real-1';
const GATEWAY = {
  hosts: ['registry.example.test'],
  attach: { kind: 'header', name: 'Authorization', scheme: 'Bearer' },
};

const secretRoute = (name = ''): string => `/api/runners/${runnerId}/env-secrets${name ? `/${name}` : ''}`;
const area = (page: Page): Locator => page.getByRole('region', { name: /^(Terminal|Transcript)$/ });

async function setPolicy(policy: 'allowed' | 'forbidden'): Promise<void> {
  await ok(
    await cast.o.api.put(`/api/orgs/${cast.orgId}/secret-policy`, { data: { policy } }),
    200,
    `policy ${policy}`,
  );
}

async function addSecret(name: string, value: string, mode: 'exposed' | 'gateway' | 'setup_only'): Promise<void> {
  const data = mode === 'gateway' ? { name, value, mode, gateway: GATEWAY } : { name, value, mode };
  await ok(await cast.o.api.post(secretRoute(), { data }), 201, `add ${name}`);
}

/** A run on P1 started by O's trigger comment on a new fake pull request; returns its id without waiting. */
async function startRun(): Promise<string> {
  const number = randomInt(100_000, 1_000_000_000);
  await ok(
    await cast.o.api.post('/dev/fake/tickets', {
      data: { repoPath: REPO_P1, number, kind: 'pr', title: 'run secret policy' },
    }),
    201,
    'fake ticket',
  );
  const comment = await postFakeComment(cast.o.api, {
    side: 'code',
    repoPath: REPO_P1,
    ticketRef: String(number),
    projectId: cast.p1,
    authorId: providerUserOf(cast.o).providerUserId,
    authorHandle: cast.o.handle,
    body: '/rbac-run',
  });
  expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();
  const runId = comment.runId ?? '';
  runs.push(runId);
  return runId;
}

async function openRun(runId: string): Promise<Page> {
  const run = await runOf(cast.o.page, runId);
  await cast.o.page.goto(`/o/${cast.slug}/p/${cast.p1}/runs/${run.number}`);
  await expect(runHeader(cast.o.page)).toBeVisible();
  return cast.o.page;
}

async function expectNoValueOnPage(page: Page, value: string): Promise<void> {
  expect(await page.locator('body').innerText()).not.toContain(value);
  expect(await page.content()).not.toContain(value);
}

test.afterEach(async () => {
  for (const runId of runs.splice(0)) await cast.o.api.post(`/api/runs/${runId}/cancel`).catch(() => null);
  for (const name of [DB, GW, SETUP]) await cast.o.api.delete(secretRoute(name)).catch(() => null);
  await setPolicy('allowed').catch(() => null);
});

test.describe('BR-19: Forbidden + Exposed secret: run fails naming the variable', () => {
  test('TC-19.1: a run on a runner with Exposed E2E_DB_PASS under Forbidden fails, naming the variable and not its value', async () => {
    await addSecret(DB, DB_VALUE, 'exposed');
    await setPolicy('forbidden');
    const runId = await startRun();
    await waitForStatus(cast.o.page, runId, 'failed', 90_000);
    const page = await openRun(runId);
    await expect(
      page.getByText('Exposed secrets are turned off for this organization: E2E_DB_PASS').first(),
    ).toBeVisible();
    await expectNoValueOnPage(page, DB_VALUE);
    expect(await podLogLines(runId), 'no pod was started').toEqual([]);
  });

  test('TC-19.2: under Forbidden a runner with only Gateway and Setup only secrets starts its run', async () => {
    await addSecret(GW, 'test-gw-not-real-1', 'gateway');
    await addSecret(SETUP, 'test-setup-not-real-1', 'setup_only');
    await setPolicy('forbidden');
    const runId = await startRun();
    await waitForStatus(cast.o.page, runId, 'idle', 90_000);
  });

  test('TC-19.3: after E2E_DB_PASS is switched to Setup only, the run on that runner starts', async () => {
    await addSecret(DB, DB_VALUE, 'exposed');
    await setPolicy('forbidden');
    await ok(
      await cast.o.api.put(secretRoute(DB), { data: { mode: 'setup_only', value: DB_VALUE } }),
      200,
      'switch to Setup only',
    );
    const runId = await startRun();
    await waitForStatus(cast.o.page, runId, 'idle', 90_000);
  });
});

/** A run started under Allowed with E2E_DB_PASS Exposed, parked with Stop session, then the policy set to Forbidden. */
async function parkedRunUnderForbidden(): Promise<{ runId: string; page: Page }> {
  await addSecret(DB, DB_VALUE, 'exposed');
  const runId = await startRun();
  await waitForStatus(cast.o.page, runId, 'idle', 90_000);
  const page = await openRun(runId);
  await runHeader(page).getByRole('button', { name: 'Stop session' }).click();
  await expect(page.getByText(/^Stopped: can be resumed for /)).toBeVisible({ timeout: 60_000 });
  await waitForStatus(page, runId, 'paused', 60_000);
  await setPolicy('forbidden');
  return { runId, page };
}

test.describe('BR-27: Resume under a refusal stays parked', () => {
  test('TC-27.1: Resume of a parked run under Forbidden with Exposed E2E_DB_PASS fails, naming the variable, and the run stays paused', async () => {
    const { runId, page } = await parkedRunUnderForbidden();
    await area(page).getByRole('button', { name: 'Resume' }).click();
    await expect(page.getByText(/^Resume failed.*E2E_DB_PASS/)).toBeVisible({ timeout: 60_000 });
    await expectNoValueOnPage(page, DB_VALUE);
    await expect(page.getByText(/^Stopped: can be resumed for /)).toBeVisible();
    await expect(area(page).getByRole('button', { name: 'Resume' })).toBeEnabled();
    expect((await runOf(page, runId)).status).toBe('paused');
  });

  test('TC-27.2: after E2E_DB_PASS is switched to Setup only, Resume brings the run back to running', async () => {
    const { runId, page } = await parkedRunUnderForbidden();
    await ok(
      await cast.o.api.put(secretRoute(DB), { data: { mode: 'setup_only', value: DB_VALUE } }),
      200,
      'switch to Setup only',
    );
    await area(page).getByRole('button', { name: 'Resume' }).click();
    await expect.poll(async () => (await runOf(page, runId)).status, { timeout: 90_000 }).toMatch(/^(running|idle)$/);
  });
});

test.describe('BR-19: Forbidden + Exposed secret: a setup test is refused with its reason', () => {
  test('a setup test whose script names Exposed E2E_DB_PASS under Forbidden fails and its log names the variable', async () => {
    await addSecret(DB, DB_VALUE, 'exposed');
    await ok(
      await cast.o.api.put(`/api/runners/${runnerId}/setup-script`, {
        data: { body: `echo "$${DB}"`, baseVersion: null },
      }),
      200,
      'save setup script',
    );
    await setPolicy('forbidden');
    const page = cast.o.page;
    await page.goto(`/o/${cast.slug}/p/${cast.p1}/desk/runners?runner=${runnerId}&tab=script`);
    await page.getByRole('button', { name: 'Test setup' }).click();
    await expect(page.getByText('Last test failed')).toBeVisible({ timeout: 90_000 });
    await page.getByRole('button', { name: 'View log' }).click();
    await expect(
      page.getByText('Exposed secrets are turned off for this organization: E2E_DB_PASS').first(),
    ).toBeVisible();
    await expectNoValueOnPage(page, DB_VALUE);
  });
});

test.describe('Gateway secrets: a setup test says in its log which ones it does not set', () => {
  test('a setup test whose script names Gateway GW passes and its log names the variable and not its value', async () => {
    const value = 'test-gw-not-real-2';
    await addSecret(GW, value, 'gateway');
    const script = `/api/runners/${runnerId}/setup-script`;
    const saved = (await ok(await cast.o.api.get(script), 200, 'setup script')) as { version: number } | null;
    await ok(
      await cast.o.api.put(script, { data: { body: `echo "gw=$${GW}"`, baseVersion: saved?.version ?? null } }),
      200,
      'save setup script',
    );
    const page = cast.o.page;
    await page.goto(`/o/${cast.slug}/p/${cast.p1}/desk/runners?runner=${runnerId}&tab=script`);
    await page.getByRole('button', { name: 'Test setup' }).click();
    await expect(page.getByText(/^Last test passed/)).toBeVisible({ timeout: 90_000 });
    await page.getByRole('button', { name: 'View log' }).click();
    await expect(
      page.getByText('Setup tests do not get Gateway secrets, so these are not set here: GW.').first(),
    ).toBeVisible();
    await expectNoValueOnPage(page, value);
  });
});
