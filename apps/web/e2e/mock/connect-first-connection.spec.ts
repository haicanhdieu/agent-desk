import { expect, test, type Locator, type Page } from '@playwright/test';
import type { ConnectionRequestDto } from '@agentdesk/contracts';
import { providerFixtures } from '../../src/mocks/dto/providers';
import { INVOICER_API, ORG, SESSION_MOCK_NOW, answerJson } from './mock';

/*
 * A first connection to an App made outside Agent Desk (mocked API). Such an App may have no return address, so the
 * provider leaves the person on its own page. Agent Desk opens it in a new tab, waits here and connects by itself.
 * The API side (the look-up with the entered details) is proved by apps/api/test/connections-token.int.test.ts, and the
 * whole path by e2e/local/connect-first-connection.spec.ts.
 */
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const CONNECTIONS = `/o/${ORG}/p/${INVOICER_API}/desk/connections`;
const PLUGINS_PATH = '^/api/projects/[^/]+/available-plugins$';
const REQUEST_ID = '5f0c8a3e-2b1d-4c77-9a65-0d4e8f7b6c21';
const CONNECTION_ID = '0b9d6c1a-7e42-4f58-8c3b-6a1f2e5d4c70';
const INSTALL = 'https://provider.example/apps/desk/installations/new';
const CONFIRM = 'https://provider.example/authorize';
const PEM = '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n';

/** An error status, or a request that never reaches the API (a Wi-Fi or VPN switch). */
type Failure = number | 'offline';

interface Script {
  /** What each read of the request answers, in order; the last one repeats. */
  reads: (ConnectionRequestDto | Failure)[];
  completion?: ConnectionRequestDto | number;
  /** How many completions get no answer (`unansweredWith`, a 503 unless set) before `completion` answers. */
  unanswered?: number;
  unansweredWith?: Failure;
}

const connected: ConnectionRequestDto = { status: 'connected', connectionId: CONNECTION_ID };
const waiting: ConnectionRequestDto = { status: 'waiting', approval: false };
const found = (...names: string[]): ConnectionRequestDto => ({
  status: 'found',
  accounts: names.map((name, i) => ({ id: String(i + 1), name })),
  accountId: names.length === 1 ? '1' : null,
});

/** Answers the start, the reads and the completion of a connection request; the calls made are in `window.__requests`. */
async function scriptRequest(page: Page, script: Script): Promise<void> {
  await page
    .context()
    .route('https://provider.example/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<h1>Provider page</h1>' }),
    );
  await page.addInitScript(
    ({ reads, completion, unanswered, unansweredWith, start }) => {
      const calls: string[] = [];
      Object.assign(window, { __requests: calls });
      const original = window.fetch.bind(window);
      let read = 0;
      let dropped = 0;
      // From the events, not `navigator.onLine`: that is false all along on a machine with no network.
      let offline = false;
      window.addEventListener('offline', () => (offline = true));
      window.addEventListener('online', () => (offline = false));
      const answer = (body: unknown, ok: number) => {
        // What the browser's fetch throws when the network is gone.
        if (body === 'offline' || offline) throw new TypeError('Failed to fetch');
        return typeof body === 'number'
          ? new Response(JSON.stringify({ type: 'about:blank', title: 'error', status: body }), {
              status: body,
              headers: { 'content-type': 'application/problem+json' },
            })
          : new Response(JSON.stringify(body), { status: ok, headers: { 'content-type': 'application/json' } });
      };
      window.fetch = async (input, init) => {
        const req = input instanceof Request ? input : undefined;
        const { pathname } = new URL(req ? req.url : String(input), window.location.href);
        const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
        const at = pathname.indexOf('/connection-requests');
        if (at < 0) return original(input, init);
        const tail = pathname.slice(at + '/connection-requests'.length);
        const text = typeof init?.body === 'string' ? init.body : ((await req?.clone().text()) ?? '');
        calls.push(`${method} ${tail}${tail.endsWith('/completion') ? ` ${text}` : ''}`);
        if (tail === '') return answer(start, 201);
        if (tail.endsWith('/completion')) {
          if (dropped++ < (unanswered ?? 0)) return answer(unansweredWith ?? 503, 201);
          return answer(completion ?? { status: 'connected' }, 201);
        }
        const next = reads[Math.min(read, reads.length - 1)];
        read += 1;
        return answer(next, 200);
      };
    },
    { ...script, start: { url: INSTALL, requestId: REQUEST_ID } },
  );
}

const callsOf = (page: Page) => page.evaluate(() => (window as unknown as { __requests: string[] }).__requests);

/** The GitHub App form, filled in as an admin has it from the App's own settings. */
async function fillApp(page: Page, client = false): Promise<Locator> {
  await answerJson(page, [{ path: PLUGINS_PATH, body: { agents: [], connectors: providerFixtures } }]);
  await page.goto(CONNECTIONS);
  await page.getByRole('button', { name: 'Add connector' }).first().click();
  const pane = page.getByRole('complementary');
  await pane.getByRole('radio', { name: 'GitHub', exact: true }).click();
  await pane.getByRole('radio', { name: /GitHub App/ }).check();
  await pane.getByRole('button', { name: 'Continue' }).click();
  await pane.getByLabel('App ID').fill('1234567');
  await pane.getByLabel('App slug').fill('harbor-labs-desk');
  await pane
    .getByLabel('Private key')
    .setInputFiles({ name: 'desk.pem', mimeType: 'text/plain', buffer: Buffer.from(PEM) });
  if (client) {
    await pane.getByLabel('Client ID').fill('Iv1.abc');
    await pane.getByLabel('Client secret').fill('client-secret-1');
  }
  return pane;
}
const submit = (pane: Locator) => pane.getByRole('button', { name: 'Continue to GitHub' }).click();

test.describe('a first connection to an App with no return address', () => {
  test('GitHub opens in a new tab, this page waits and connects by itself', async ({ page }) => {
    await scriptRequest(page, { reads: [waiting, waiting, found('harbor-labs')], completion: connected });
    const pane = await fillApp(page);
    const popup = page.waitForEvent('popup');
    await submit(pane);
    const tab = await popup;
    await expect(tab).toHaveURL(INSTALL);
    expect(await tab.evaluate(() => window.opener === null)).toBe(true);
    await expect(pane.getByRole('heading', { name: 'Waiting for GitHub' })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(CONNECTIONS);

    await expect(page.getByText('Connected GitHub.', { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('complementary')).toHaveCount(0);
    const calls = await callsOf(page);
    expect(calls.filter((c) => c.startsWith('POST'))).toEqual([
      'POST ',
      `POST /${REQUEST_ID}/completion {"accountId":"1"}`,
    ]);
    // One tab, however often the page read.
    expect(page.context().pages()).toHaveLength(2);
  });

  test('an App that is installed already connects at once, with no tab', async ({ page }) => {
    await scriptRequest(page, { reads: [found('harbor-labs')], completion: connected });
    await submit(await fillApp(page));
    await expect(page.getByText('Connected GitHub.', { exact: true })).toBeVisible();
    expect(page.context().pages()).toHaveLength(1);
  });

  test('an App on several accounts asks which one', async ({ page }) => {
    await scriptRequest(page, { reads: [found('harbor-labs', 'kim-hale')], completion: connected });
    const pane = await fillApp(page);
    await submit(pane);
    await expect(pane.getByRole('heading', { name: 'Which GitHub account?' })).toBeVisible();
    await expect(pane.getByRole('button', { name: 'Connect', exact: true })).toBeDisabled();
    await pane.getByRole('radio', { name: 'kim-hale' }).check();
    await pane.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(page.getByText('Connected GitHub.', { exact: true })).toBeVisible();
    expect(await callsOf(page)).toContain(`POST /${REQUEST_ID}/completion {"accountId":"2"}`);
  });

  test('an install that an owner has to approve says so and keeps waiting', async ({ page }) => {
    await scriptRequest(page, { reads: [waiting, { status: 'waiting', approval: true }] });
    const pane = await fillApp(page);
    await submit(pane);
    await expect(pane.getByRole('heading', { name: 'Waiting for an approval' })).toBeVisible({ timeout: 15_000 });
  });

  test('with a client id, the person confirms on GitHub; Back keeps the form as it was', async ({ page }) => {
    const confirm: ConnectionRequestDto = { status: 'confirm', url: CONFIRM };
    await scriptRequest(page, { reads: [found('harbor-labs'), confirm], completion: confirm });
    const pane = await fillApp(page, true);
    const popup = page.waitForEvent('popup');
    await submit(pane);
    await expect(await popup).toHaveURL(CONFIRM);
    await expect(pane.getByRole('heading', { name: 'Confirm on GitHub' })).toBeVisible();
    await expect(pane.getByText(/because Client ID and Client secret are filled in/)).toBeVisible();
    await pane.getByRole('button', { name: 'Back to the details' }).click();
    await expect(pane.getByLabel('App ID')).toHaveValue('1234567');
    await expect(pane.getByText('desk.pem')).toBeVisible();
  });

  test('a provider that does not answer for a moment is asked again; a request that is gone ends the wait', async ({
    page,
  }) => {
    await scriptRequest(page, { reads: [waiting, 503, 404] });
    const pane = await fillApp(page);
    await submit(pane);
    await expect(pane.getByText('GitHub is not answering. Agent Desk keeps trying.')).toBeVisible({ timeout: 15_000 });
    await expect(pane.getByText('Could not connect to GitHub')).toBeVisible({ timeout: 15_000 });
    await expect(pane.getByLabel('App ID')).toHaveValue('1234567');
  });

  test('a completion that gets no answer is sent again, and the form is not dropped', async ({ page }) => {
    await scriptRequest(page, { reads: [found('harbor-labs')], completion: connected, unanswered: 1 });
    const pane = await fillApp(page);
    await submit(pane);
    await expect(pane.getByText('GitHub is not answering. Agent Desk keeps trying.')).toBeVisible();
    await expect(page.getByText('Connected GitHub.', { exact: true })).toBeVisible({ timeout: 15_000 });
    expect((await callsOf(page)).filter((c) => c.includes('/completion'))).toHaveLength(2);
  });

  test('a read that does not reach the API is read again, from the first one on', async ({ page }) => {
    await scriptRequest(page, { reads: ['offline', waiting, 'offline', found('harbor-labs')], completion: connected });
    const pane = await fillApp(page);
    await submit(pane);
    await expect(pane.getByRole('heading', { name: 'Trying again' })).toBeVisible();
    await expect(pane.getByRole('heading', { name: 'Waiting for GitHub' })).toBeVisible({ timeout: 15_000 });
    await expect(pane.getByText('GitHub is not answering. Agent Desk keeps trying.')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Connected GitHub.', { exact: true })).toBeVisible({ timeout: 20_000 });
  });

  test('a completion that does not reach the API is sent again, with no tab to open and nothing else read', async ({
    page,
  }) => {
    await scriptRequest(page, {
      reads: [found('harbor-labs')],
      completion: connected,
      unanswered: 2,
      unansweredWith: 'offline',
    });
    const pane = await fillApp(page);
    await submit(pane);
    await expect(pane.getByRole('heading', { name: 'Trying again' })).toBeVisible();
    await expect(pane.getByRole('link', { name: /Open GitHub/ })).toHaveCount(0);
    await expect(page.getByText('Connected GitHub.', { exact: true })).toBeVisible({ timeout: 15_000 });
    const calls = await callsOf(page);
    const sent = calls.flatMap((c, i) => (c.includes('/completion') ? [i] : []));
    expect(sent).toHaveLength(3);
    // No read, and so no call to the provider, between the retries.
    expect(calls.slice(sent[0], sent[2]).filter((c) => c.startsWith('GET'))).toEqual([]);
  });

  test('when the browser blocks the new tab, the person opens GitHub from the pane and this page connects', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      window.open = () => null;
    });
    await scriptRequest(page, {
      reads: [waiting, waiting, waiting, found('harbor-labs')],
      completion: connected,
    });
    const pane = await fillApp(page);
    await submit(pane);
    await expect(pane.getByText('Open GitHub with the button below.', { exact: false })).toBeVisible();
    expect(page.context().pages()).toHaveLength(1);

    const popup = page.waitForEvent('popup');
    await pane.getByRole('link', { name: 'Open GitHub', exact: true }).click();
    await expect(await popup).toHaveURL(INSTALL);
    await expect(page.getByText('Connected GitHub.', { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('complementary')).toHaveCount(0);
  });

  test('Back while offline drops the completion: nothing is sent when the network returns', async ({ page }) => {
    await page.clock.install({ time: new Date(SESSION_MOCK_NOW) });
    await scriptRequest(page, { reads: [found('harbor-labs')], completion: connected, unanswered: 1 });
    const pane = await fillApp(page);
    await submit(pane);
    await expect(pane.getByRole('heading', { name: 'Trying again' })).toBeVisible();
    // The browser's own events, sent by hand: `setOffline` sends none on a machine that has no network anyway.
    const network = (state: 'online' | 'offline') =>
      page.evaluate((type) => void window.dispatchEvent(new Event(type)), state);
    await network('offline');
    // Longer than the time until the completion is sent again.
    await page.clock.runFor(5000);
    await pane.getByRole('button', { name: 'Back to the details' }).click();
    const sent = async () => (await callsOf(page)).filter((c) => c.includes('/completion')).length;
    const before = await sent();
    await network('online');
    await page.clock.runFor(5000);
    expect(await sent()).toBe(before);
    await expect(page.getByText('Connected GitHub.', { exact: true })).toHaveCount(0);
    await expect(pane.getByLabel('App ID')).toHaveValue('1234567');
  });

  test('closing the pane ends the wait: nothing is read or connected after it', async ({ page }) => {
    await page.clock.install({ time: new Date(SESSION_MOCK_NOW) });
    await scriptRequest(page, { reads: [waiting, waiting, found('harbor-labs')], completion: connected });
    const pane = await fillApp(page);
    await submit(pane);
    await expect(pane.getByRole('heading', { name: 'Waiting for GitHub' })).toBeVisible();
    // Back from the provider's tab, as the person is when they press a key here.
    await page.bringToFront();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('complementary')).toHaveCount(0);
    const before = (await callsOf(page)).length;
    // Longer than two reads apart.
    await page.clock.runFor(7000);
    expect(await callsOf(page)).toHaveLength(before);
  });

  test('back from an App with a return address, an install that waits for an owner says so', async ({ page }) => {
    await page.goto(`${CONNECTIONS}?connectPending=github`);
    await expect(page.getByText('GitHub waits for an approval')).toBeVisible();
    await expect(page.getByText(/If the tab where you started is still waiting, leave it open/)).toBeVisible();
    await expect(page.getByText('GitHub was not connected')).toHaveCount(0);
  });
});
