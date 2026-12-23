import { createHash, randomInt } from 'node:crypto';
import { expect, test, type APIResponse, type Locator, type Page } from '@playwright/test';
import { z } from 'zod';
import { API, defaultRunnerId, ok, podLogLines, postFakeComment, waitForStatus } from './helpers';
import { REPO_P1, buildCast, disposeCast, providerUserOf, type Actor, type Cast } from './rbac-cast';

/*
 * Local end-to-end for the org exposed-secrets setting on runner secrets, by role (ADR-0107 and ADR-0104:
 * BR-20 TC-20.1 to TC-20.7, BR-37 TC-37.1 to TC-37.3). The cast of rbac-cast.ts gives the owner O and an org admin D
 * who is not an owner; both hold `secret:update` on P1, only O holds `secret-policy:update`. Every Given (the policy,
 * the secrets) goes over the API as the owner; the Steps go through the UI, except the raw requests of TC-20.2 and
 * TC-20.4. A run's pod log carries `agentdesk: env <NAME> <first 12 hex of sha256(value)>` for every `E2E_*` env.
 */

test.describe.configure({ timeout: 300_000, mode: 'serial' });

let cast: Cast;
let runnerId: string;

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
const LEGACY = 'E2E_LEGACY_TOKEN';
const NAMES = [DB, GW, LEGACY];
const GATEWAY = {
  hosts: ['registry.example.test'],
  attach: { kind: 'header', name: 'Authorization', scheme: 'Bearer' },
};
const REASON = 'Only an organization owner can add an exposed secret.';

const Problem = z.looseObject({
  errors: z.array(z.looseObject({ pointer: z.string() })).optional(),
});
const hash12 = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 12);

const secretsUrl = (): string => `/o/${cast.slug}/p/${cast.p1}/desk/runners?tab=environment`;
const secrets = (page: Page): Locator => page.getByRole('region', { name: 'Secrets' });
const secretItem = (page: Page, name: string): Locator => secrets(page).getByRole('listitem').filter({ hasText: name });
const exposedCard = (page: Page): Locator => secrets(page).getByRole('radio', { name: /^Exposed/ });
const secretRoute = (name = ''): string => `/api/runners/${runnerId}/env-secrets${name ? `/${name}` : ''}`;

async function setPolicy(policy: 'allowed' | 'owner_only'): Promise<void> {
  await ok(
    await cast.o.api.put(`/api/orgs/${cast.orgId}/secret-policy`, { data: { policy } }),
    200,
    `policy ${policy}`,
  );
}

async function addAsOwner(name: string, value: string, mode: 'exposed' | 'gateway'): Promise<void> {
  const data = mode === 'gateway' ? { name, value, mode, gateway: GATEWAY } : { name, value, mode };
  await ok(await cast.o.api.post(secretRoute(), { data }), 201, `add ${name}`);
}

async function openEnv(who: Actor): Promise<void> {
  await who.page.goto(secretsUrl());
  await expect(secrets(who.page).getByRole('button', { name: 'Add secret' })).toBeVisible();
}

async function expectRefusedAtMode(res: APIResponse, value: string): Promise<void> {
  expect(res.status()).toBe(409);
  const text = await res.text();
  expect(Problem.parse(JSON.parse(text)).errors?.map((e) => e.pointer)).toContain('/mode');
  expect(text).not.toContain(value);
}

async function addSecretInUi(who: Actor, name: string, value: string): Promise<void> {
  const form = secrets(who.page).getByRole('group', { name: 'Add secret' });
  await secrets(who.page).getByRole('button', { name: 'Add secret' }).click();
  await form.getByRole('textbox', { name: 'Name' }).fill(name);
  await form.getByLabel('Value', { exact: true }).fill(value);
  await form.getByRole('radio', { name: /^Exposed/ }).check();
  await form.getByRole('button', { name: 'Add secret' }).click();
}

async function replaceInUi(who: Actor, name: string, value: string, pickExposed: boolean): Promise<void> {
  await secrets(who.page)
    .getByRole('button', { name: `Edit ${name}` })
    .click();
  if (pickExposed) await exposedCard(who.page).check();
  await secrets(who.page).getByLabel('New value', { exact: true }).fill(value);
  await secrets(who.page).getByRole('button', { name: 'Save' }).click();
  await expect(secrets(who.page).getByLabel('New value', { exact: true })).toHaveCount(0);
}

/** A run on P1 started by O's trigger comment, awaited idle; the pod log is read by the caller. */
async function startRun(): Promise<string> {
  const number = randomInt(100_000, 1_000_000_000);
  await ok(
    await cast.o.api.post('/dev/fake/tickets', {
      data: { repoPath: REPO_P1, number, kind: 'pr', title: 'secret policy run' },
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
  await waitForStatus(cast.o.page, runId, 'idle', 90_000);
  return runId;
}

async function expectHashLine(runId: string, name: string, value: string): Promise<void> {
  await expect
    .poll(async () => (await podLogLines(runId)).includes(`agentdesk: env ${name} ${hash12(value)}`), {
      timeout: 60_000,
    })
    .toBe(true);
}

test.afterEach(async () => {
  for (const name of NAMES) await cast.o.api.delete(secretRoute(name)).catch(() => null);
  await setPolicy('allowed').catch(() => null);
});

test.describe('BR-20: Owner only: only org owners add or switch to Exposed', () => {
  test('TC-20.1: an org admin who is not owner presses Add secret and the Exposed card is disabled with its reason', async () => {
    await setPolicy('owner_only');
    await openEnv(cast.d);
    await secrets(cast.d.page).getByRole('button', { name: 'Add secret' }).click();
    await expect(exposedCard(cast.d.page)).toBeDisabled();
    await expect(secrets(cast.d.page).getByText(REASON)).toBeVisible();
  });

  test('TC-20.2: the same admin posting an Exposed secret gets 409 at /mode with no value, and the Environment tab shows no E2E_DB_PASS', async () => {
    await setPolicy('owner_only');
    const value = 'test-dbpass-not-real-1';
    const res = await cast.d.api.post(secretRoute(), { data: { name: DB, value, mode: 'exposed' } });
    await expectRefusedAtMode(res, value);
    await openEnv(cast.d);
    await expect(secrets(cast.d.page).getByText(DB)).toHaveCount(0);
  });

  test('TC-20.3: the same admin edits Gateway secret GW and the Exposed card is disabled with its reason', async () => {
    await addAsOwner(GW, 'test-gw-not-real-1', 'gateway');
    await setPolicy('owner_only');
    await openEnv(cast.d);
    await secrets(cast.d.page)
      .getByRole('button', { name: `Edit ${GW}` })
      .click();
    await expect(exposedCard(cast.d.page)).toBeDisabled();
    await expect(secrets(cast.d.page).getByText(REASON)).toBeVisible();
  });

  test('TC-20.4: the same admin switching GW to Exposed gets 409 at /mode and GW still shows Gateway', async () => {
    await addAsOwner(GW, 'test-gw-not-real-1', 'gateway');
    await setPolicy('owner_only');
    const value = 'test-gw-not-real-2';
    const res = await cast.d.api.put(secretRoute(GW), { data: { mode: 'exposed', value } });
    await expectRefusedAtMode(res, value);
    await openEnv(cast.d);
    await expect(secretItem(cast.d.page, GW)).toContainText('Gateway');
    await expect(secretItem(cast.d.page, GW)).not.toContainText('Exposed');
  });

  test('TC-20.5: the org owner adds E2E_DB_PASS as Exposed under Owner only: saved, the row shows Exposed', async () => {
    await setPolicy('owner_only');
    await openEnv(cast.o);
    await addSecretInUi(cast.o, DB, 'test-dbpass-1');
    await expect(secretItem(cast.o.page, DB)).toContainText('Exposed');
    await cast.o.page.reload();
    await expect(secretItem(cast.o.page, DB)).toContainText('Exposed');
  });

  test('TC-20.6: the org owner switches GW to Exposed under Owner only: saved, the row shows Exposed', async () => {
    await addAsOwner(GW, 'test-gw-not-real-1', 'gateway');
    await setPolicy('owner_only');
    await openEnv(cast.o);
    await replaceInUi(cast.o, GW, 'test-gw-ex-1', true);
    await expect(secretItem(cast.o.page, GW)).toContainText('Exposed');
    await cast.o.page.reload();
    await expect(secretItem(cast.o.page, GW)).toContainText('Exposed');
  });

  test('TC-20.7: under Allowed the same org admin adds E2E_DB_PASS as Exposed: saved, the row shows Exposed', async () => {
    await setPolicy('allowed');
    await openEnv(cast.d);
    await addSecretInUi(cast.d, DB, 'test-dbpass-1');
    await expect(secretItem(cast.d.page, DB)).toContainText('Exposed');
    await cast.d.page.reload();
    await expect(secretItem(cast.d.page, DB)).toContainText('Exposed');
  });
});

test.describe('BR-37: Owner only: the admin keeps Exposed secrets working', () => {
  test('TC-37.1: the admin edits the owner-added Exposed E2E_DB_PASS: the Exposed card stays picked and enabled, and a new value saves', async () => {
    await addAsOwner(DB, 'test-dbpass-not-real-1', 'exposed');
    await setPolicy('owner_only');
    await openEnv(cast.d);
    await secrets(cast.d.page)
      .getByRole('button', { name: `Edit ${DB}` })
      .click();
    await expect(exposedCard(cast.d.page)).toBeChecked();
    await expect(exposedCard(cast.d.page)).toBeEnabled();
    await replaceInUi(cast.d, DB, 'test-dbpass-12', false).catch(async () => {
      // The edit form is already open: only type the value and save.
      await secrets(cast.d.page).getByLabel('New value', { exact: true }).fill('test-dbpass-12');
      await secrets(cast.d.page).getByRole('button', { name: 'Save' }).click();
    });
    await expect(secrets(cast.d.page).getByLabel('New value', { exact: true })).toHaveCount(0);
    await expect(secretItem(cast.d.page, DB)).toContainText('Exposed');
  });

  test('TC-37.2: after the admin replaced the value, a run starts and its E2E_DB_PASS hash line is the hash of the new value', async () => {
    await addAsOwner(DB, 'test-dbpass-not-real-1', 'exposed');
    await setPolicy('owner_only');
    const value = 'test-dbpass-not-real-2';
    await ok(await cast.d.api.put(secretRoute(DB), { data: { value } }), 200, 'admin replaces the value');
    const runId = await startRun();
    try {
      await expectHashLine(runId, DB, value);
    } finally {
      await cast.o.api.post(`/api/runs/${runId}/cancel`).catch(() => null);
    }
  });

  test('TC-37.3: a runner secret an upgrade left Exposed (E2E_LEGACY_TOKEN) still starts a run with the hash of its real value', async () => {
    const value = 'test-legacy-not-real-1';
    await addAsOwner(LEGACY, value, 'exposed');
    await setPolicy('owner_only');
    const runId = await startRun();
    try {
      await expectHashLine(runId, LEGACY, value);
    } finally {
      await cast.o.api.post(`/api/runs/${runId}/cancel`).catch(() => null);
    }
  });
});
