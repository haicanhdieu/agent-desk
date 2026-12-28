import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import {
  asPlatformAdmin,
  createBareProject,
  createOrg,
  inviteAndSignIn,
  listConnections,
  restoreConnection,
  revokeConnection,
} from './helpers';

/*
 * A first connection to an App that the provider never sends the browser back from, against the stack. The fake
 * provider's App ids that start with 99 stand for one: its install page records the install and stops there. The page
 * that started the connect finds the install with the entered details and connects by itself (ADR-0105).
 */
test.describe.configure({ timeout: 180_000 });

/** An org admin on a new project, and a member of the same org. */
async function cast(browser: { newContext: () => Promise<BrowserContext> }) {
  const tag = randomBytes(4).toString('hex');
  const pa = await asPlatformAdmin();
  const org = await createOrg(pa, `First connection ${tag}`, `first-${tag}`);
  const join = async (roleKey: 'admin' | 'member') => {
    const page = await (await browser.newContext()).newPage();
    await inviteAndSignIn(page, pa, org.id, `first-${roleKey}-${tag}`, roleKey, { type: 'org' });
    return page;
  };
  const admin = await join('admin');
  const member = await join('member');
  const { projectId } = await createBareProject(admin, { name: `First ${tag}` });
  await pa.dispose();
  const slug = `first-${tag}`;
  return { admin, member, projectId, slug, url: `/o/${slug}/p/${projectId}/desk/connections` };
}

/** The fake App ids by what their provider asks for: 99 nothing, 97 a confirmation, 96 an owner's approval. */
const newAppId = (kind: '99' | '97' | '96' = '99') => `${kind}${randomInt(100_000, 999_999)}`;

/** Fills the App's setup fields in the open pane and leaves for the provider. */
async function fillAndContinue(pane: Locator, appId: string) {
  await pane.getByLabel('App ID', { exact: true }).fill(appId);
  await pane.getByLabel('Private key', { exact: true }).setInputFiles({
    name: 'fake-app.pem',
    mimeType: 'application/x-pem-file',
    buffer: Buffer.from('fake-private-key'),
  });
  await pane.getByRole('button', { name: 'Continue to Fake', exact: true }).click();
}

async function submitApp(page: Page, url: string, appId: string) {
  await page.goto(url);
  await page.getByRole('button', { name: 'Add connector', exact: true }).first().click();
  const pane = page.getByRole('complementary');
  await pane.getByRole('radio', { name: 'Fake', exact: true }).click();
  await pane.getByRole('radio', { name: 'App install' }).check();
  await pane.getByRole('button', { name: 'Continue', exact: true }).click();
  await fillAndContinue(pane, appId);
  return pane;
}

test('a first connection finishes by itself though the provider sends nobody back', async ({ browser }) => {
  const { admin, projectId, url } = await cast(browser);
  const popup = admin.waitForEvent('popup');
  const pane = await submitApp(admin, url, newAppId());
  const tab = await popup;
  await expect(pane.getByRole('heading', { name: 'Waiting for Fake' })).toBeVisible();
  expect(await listConnections(admin, projectId)).toEqual([]);

  await tab.getByRole('button', { name: 'Install on account 2' }).click();
  await expect(tab.getByText('This page sends nobody back.')).toBeVisible();

  await expect(admin.getByText('Connected Fake.', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(
    admin.getByRole('region', { name: 'Connectors list' }).getByRole('listitem', { name: 'Fake connection' }),
  ).toContainText('Fake account 2');
  expect((await listConnections(admin, projectId)).map((c) => c.accountName)).toEqual(['Fake account 2']);
});

test('an App installed on two accounts before the first connection asks which one', async ({ browser }) => {
  const { admin, projectId, url } = await cast(browser);
  const appId = newAppId();
  for (const account of [1, 2]) await admin.goto(`/dev/fake/install?app=${appId}&account=${account}&install=1`);
  const pane = await submitApp(admin, url, appId);
  await expect(pane.getByRole('heading', { name: 'Which Fake account?' })).toBeVisible();
  await pane.getByRole('radio', { name: 'Fake account 1' }).check();
  await pane.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(admin.getByText('Connected Fake.', { exact: true })).toBeVisible({ timeout: 30_000 });
  expect((await listConnections(admin, projectId)).map((c) => c.accountName)).toEqual(['Fake account 1']);
});

test('a provider that asks for a confirmation connects only after the person confirmed', async ({ browser }) => {
  const { admin, projectId, slug, url } = await cast(browser);
  const popup = admin.waitForEvent('popup');
  const pane = await submitApp(admin, url, newAppId('97'));
  const install = await popup;
  const confirmPopup = admin.waitForEvent('popup');
  await install.getByRole('button', { name: 'Install on account 2' }).click();
  const confirm = await confirmPopup;
  await expect(pane.getByRole('heading', { name: 'Confirm on Fake' })).toBeVisible();
  expect(await listConnections(admin, projectId)).toEqual([]);

  await confirm.getByRole('button', { name: 'Continue as account 2' }).click();
  await expect(confirm.getByText('Connected Fake.', { exact: true })).toBeVisible();
  await expect(admin.getByText('Connected Fake.', { exact: true })).toBeVisible({ timeout: 30_000 });
  expect((await listConnections(admin, projectId)).map((c) => c.accountName)).toEqual(['Fake account 2']);

  // The completion only asked for the confirmation: the audit entry does not call it completed.
  await admin.goto(`/o/${slug}/settings/audit`);
  await expect(admin.getByText('continued a connection request').first()).toBeVisible();
});

test('an install that an owner has to approve connects once it is approved', async ({ browser }) => {
  const { admin, projectId, url } = await cast(browser);
  const popup = admin.waitForEvent('popup');
  const pane = await submitApp(admin, url, newAppId('96'));
  const tab = await popup;
  await tab.getByRole('button', { name: 'Install on account 1' }).click();
  await expect(pane.getByRole('heading', { name: 'Waiting for an approval' })).toBeVisible({ timeout: 30_000 });
  expect(await listConnections(admin, projectId)).toEqual([]);

  await tab.getByRole('button', { name: 'Approve as an owner' }).click();
  await expect(admin.getByText('Connected Fake.', { exact: true })).toBeVisible({ timeout: 30_000 });
  expect((await listConnections(admin, projectId)).map((c) => c.accountName)).toEqual(['Fake account 1']);
});

test('a return from the provider while the page waits makes one connection', async ({ browser }) => {
  const { admin, projectId, url } = await cast(browser);
  const popup = admin.waitForEvent('popup');
  const pane = await submitApp(admin, url, newAppId());
  const tab = await popup;
  await expect(pane.getByRole('heading', { name: 'Waiting for Fake' })).toBeVisible();

  // What a provider with a return address does in its own tab.
  const state = new URL(tab.url()).searchParams.get('state') ?? '';
  await tab.goto(`/api/connections/fake/callback?${new URLSearchParams({ state, account: '2' }).toString()}`);
  await expect(tab.getByText('Connected Fake.', { exact: true })).toBeVisible();
  // The waiting page learns of it by itself.
  await expect(admin.getByText('Connected Fake.', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(admin.getByRole('complementary')).toHaveCount(0);
  expect((await listConnections(admin, projectId)).map((c) => c.accountName)).toEqual(['Fake account 2']);
});

/** Where a provider with a return address sends its own tab: the callback, with the state its page was opened with. */
const callbackOf = (tab: Page, query: Record<string, string>) => {
  const state = new URL(tab.url()).searchParams.get('state') ?? '';
  return `/api/connections/fake/callback?${new URLSearchParams({ state, ...query }).toString()}`;
};

test('a return that still needs a confirmation is sent on to the provider and connects after it', async ({
  browser,
}) => {
  const { admin, projectId, url } = await cast(browser);
  const popup = admin.waitForEvent('popup');
  const pane = await submitApp(admin, url, newAppId('97'));
  const tab = await popup;
  await expect(pane.getByRole('heading', { name: 'Waiting for Fake' })).toBeVisible();

  await tab.goto(callbackOf(tab, { account: '2' }));
  await expect(tab.getByRole('button', { name: 'Continue as account 2' })).toBeVisible();
  expect(await listConnections(admin, projectId)).toEqual([]);

  await tab.getByRole('button', { name: 'Continue as account 2' }).click();
  await expect(tab.getByText('Connected Fake.', { exact: true })).toBeVisible();
  await expect(admin.getByText('Connected Fake.', { exact: true })).toBeVisible({ timeout: 30_000 });
  expect((await listConnections(admin, projectId)).map((c) => c.accountName)).toEqual(['Fake account 2']);
});

test('a return that only asked an owner says so, and connects once it is approved', async ({ browser }) => {
  const { admin, projectId, url } = await cast(browser);
  const appId = newAppId('96');
  const popup = admin.waitForEvent('popup');
  const pane = await submitApp(admin, url, appId);
  const tab = await popup;
  await expect(pane.getByRole('heading', { name: 'Waiting for Fake' })).toBeVisible();
  const back = callbackOf(tab, { setup_action: 'request' });
  await tab.getByRole('button', { name: 'Install on account 1' }).click();
  await expect(tab.getByRole('button', { name: 'Approve as an owner' })).toBeVisible();

  await tab.goto(back);
  await expect(tab.getByText('Fake waits for an approval')).toBeVisible();
  expect(await listConnections(admin, projectId)).toEqual([]);

  await tab.goto(`/dev/fake/install?app=${appId}&account=1&approve=1`);
  await expect(admin.getByText('Connected Fake.', { exact: true })).toBeVisible({ timeout: 30_000 });
  expect((await listConnections(admin, projectId)).map((c) => c.accountName)).toEqual(['Fake account 1']);
});

test('a return that arrives after the page already connected lands on that connection', async ({ browser }) => {
  const { admin, projectId, url } = await cast(browser);
  const popup = admin.waitForEvent('popup');
  await submitApp(admin, url, newAppId());
  const tab = await popup;
  const back = callbackOf(tab, { account: '2' });
  await tab.getByRole('button', { name: 'Install on account 2' }).click();
  await expect(admin.getByText('Connected Fake.', { exact: true })).toBeVisible({ timeout: 30_000 });
  const before = await listConnections(admin, projectId);

  await tab.goto(back);
  await expect(tab.getByText('Connected Fake.', { exact: true })).toBeVisible();
  expect((await listConnections(admin, projectId)).map((c) => c.id)).toEqual(before.map((c) => c.id));
  expect(before).toHaveLength(1);
});

test('a reconnect waits for the provider too and keeps the same connection', async ({ browser }) => {
  const { admin, projectId, url } = await cast(browser);
  // An account of this test's own: revoking it must not touch another spec's connection.
  const account = randomInt(1000, 999_999);
  const first = newAppId();
  await admin.goto(`/dev/fake/install?app=${first}&account=${account}&install=1`);
  await submitApp(admin, url, first);
  await expect(admin.getByText('Connected Fake.', { exact: true })).toBeVisible({ timeout: 30_000 });
  const before = await listConnections(admin, projectId);
  const id = before[0]?.id ?? '';
  await revokeConnection(admin, `fake-${account}`);
  // Listing is a provider call: its refusal marks the connection Needs reconnect.
  await admin.request.get(`/api/projects/${projectId}/connections/${id}/repos`);
  await expect
    .poll(async () => (await listConnections(admin, projectId))[0]?.health, { timeout: 30_000 })
    .toBe('needs_reconnect');
  await restoreConnection(admin, `fake-${account}`);

  await admin.goto(url);
  await admin.getByRole('button', { name: 'Reconnect', exact: true }).click();
  const pane = admin.getByRole('complementary');
  const popup = admin.waitForEvent('popup');
  // Another App of the project's own, not installed yet.
  const second = newAppId();
  await fillAndContinue(pane, second);
  const tab = await popup;
  await expect(pane.getByRole('heading', { name: 'Waiting for Fake' })).toBeVisible();

  await tab.goto(`/dev/fake/install?app=${second}&account=${account}&install=1`);
  await expect(admin.getByText('Connected Fake.', { exact: true })).toBeVisible({ timeout: 30_000 });
  const after = await listConnections(admin, projectId);
  expect(after.map((c) => [c.id, c.health])).toEqual([[id, 'working']]);
});

test('a member can neither read nor complete a started connection', async ({ browser }) => {
  const { admin, member, projectId } = await cast(browser);
  const requests = `/api/projects/${projectId}/connection-requests`;
  const started = await admin.request.post(requests, {
    data: { provider: 'fake', method: 'app', setup: { appId: newAppId(), privateKey: 'fake-private-key' } },
  });
  expect(started.status()).toBe(201);
  const { requestId } = (await started.json()) as { requestId: string };
  for (const id of [requestId, randomUUID()]) {
    expect((await member.request.get(`${requests}/${id}`)).status()).toBe(403);
    expect((await member.request.post(`${requests}/${id}/completion`, { data: { accountId: '1' } })).status()).toBe(
      403,
    );
  }
  expect((await admin.request.get(`${requests}/${requestId}`)).status()).toBe(200);
  expect(await listConnections(admin, projectId)).toEqual([]);
});
