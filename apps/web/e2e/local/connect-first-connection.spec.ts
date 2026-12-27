import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { asPlatformAdmin, createBareProject, createOrg, inviteAndSignIn, listConnections } from './helpers';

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
  return { admin, member, projectId, url: `/o/first-${tag}/p/${projectId}/desk/connections` };
}

const newAppId = () => `99${randomInt(100_000, 999_999)}`;

async function submitApp(page: Page, url: string, appId: string) {
  await page.goto(url);
  await page.getByRole('button', { name: 'Add connector', exact: true }).first().click();
  const pane = page.getByRole('complementary');
  await pane.getByRole('radio', { name: 'Fake', exact: true }).click();
  await pane.getByRole('radio', { name: 'App install' }).check();
  await pane.getByRole('button', { name: 'Continue', exact: true }).click();
  await pane.getByLabel('App ID', { exact: true }).fill(appId);
  await pane.getByLabel('Private key', { exact: true }).setInputFiles({
    name: 'fake-app.pem',
    mimeType: 'application/x-pem-file',
    buffer: Buffer.from('fake-private-key'),
  });
  await pane.getByRole('button', { name: 'Continue to Fake', exact: true }).click();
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
