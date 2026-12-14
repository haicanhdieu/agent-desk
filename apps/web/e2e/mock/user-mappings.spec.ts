import { expect, test, type Locator, type Page } from '@playwright/test';
import { INVOICER_API, ORG, answerJson, answerRequest, seedShell } from './mock';

/*
 * The Provider users page of a connection of the project (BR-1, BR-2, BR-3, BR-5, BR-6, BR-8, BR-31, BR-32 of the
 * provider user mapping, and project connections BR-26), mocked. It opens from the connection on the
 * project's Connections page, and a mapping applies to that connection only. Fixtures (src/mocks/dto/userMappings.ts,
 * connections.ts, access.ts): the GitHub connection of harbor-labs has four mappings (@kim-hale, @jordan-wu, @mira-chen,
 * @lee-park-dev); the GitHub connection of kim-hale has none. Both are shared by the projects of the org in the mock.
 * GitHub lists 64 users (@dana-lee, @priya-n, three accounts that cannot be mapped and 55 `member-NN` accounts, so the
 * picker's cap of 50 shows). The org's people are Alice and Bob.
 */
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const HARBOR = 'c0000000-0000-4000-8000-000000000001';
const EMPTY = 'c0000000-0000-4000-8000-000000000002';
const BOB = 'user-bob';
const CONNECTIONS = `/o/${ORG}/p/${INVOICER_API}/desk/connections`;
const peopleOf = (connection: string): string => `${CONNECTIONS}/${connection}/people`;
const MAPPINGS = /\/api\/projects\/[^/]+\/connections\/[^/]+\/user-mappings$/;

/** The login of a mapped row, never the toast that repeats it. */
const loginText = (page: Page, name: string): Locator => page.getByText(`@${name}`, { exact: true });

/** What `GET /api/me/access` answers for someone whose only grants are these permissions on the project. */
const access = (permissions: string[]) => ({
  userId: 'user-alice',
  platformAdmin: false,
  assignments: [
    {
      roleKey: 'reader',
      scope: { type: 'project', projectId: INVOICER_API },
      permissions: permissions.map((permission) => ({ permission, condition: 'any' })),
    },
  ],
});

async function expectNoAccess(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: "You don't have access" })).toBeVisible();
  await expect(loginText(page, 'kim-hale')).toHaveCount(0);
}

const addDialog = (page: Page): Locator => page.getByRole('dialog', { name: 'Map a GitHub user' });

async function openAdd(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Add mapping' }).first().click();
  const dialog = addDialog(page);
  await expect(dialog).toBeVisible();
  return dialog;
}

async function pickGithubUser(dialog: Locator, page: Page, login: string): Promise<void> {
  await dialog.getByRole('combobox', { name: /GitHub user/ }).click();
  await page.getByRole('option', { name: new RegExp(login) }).click();
}

async function pickPerson(dialog: Locator, page: Page, name: string): Promise<void> {
  await dialog.getByRole('combobox', { name: /Agent Desk user/ }).click();
  await page.getByRole('option', { name: new RegExp(name) }).click();
}

test('a very long login never hides the display name or widens the list', async ({ page }) => {
  const login = 'service_account_project_89972842_25ab35482512673287af8633faac3cd9';
  await answerJson(page, [
    {
      path: '/api/projects/[^/]+/connections/[^/]+/provider-users$',
      body: { items: [{ providerUserId: '2473749', login, displayName: 'Docs Robot' }] },
    },
  ]);
  await page.goto(peopleOf(EMPTY));
  const dialog = await openAdd(page);
  await dialog.getByRole('combobox', { name: /GitHub user/ }).click();
  const option = page.getByRole('option', { name: new RegExp(login) });

  const nameShownWhole = await option
    .getByText('Docs Robot', { exact: true })
    .evaluate((el) => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth);
  expect(nameShownWhole).toBe(true);
  await expect(option.getByText('id 2473749')).toBeInViewport({ ratio: 1 });
  const overflow = await page
    .getByRole('listbox')
    .evaluate((el) => (el.parentElement ? el.parentElement.scrollWidth - el.parentElement.clientWidth : -1));
  expect(overflow).toBe(0);
});

/**
 * How the connection's directory (GET .../provider-users) answers from now on: `ok`, `unavailable` (503) or `reauth`
 * (409). The mock handlers keep this switch inside the app, so the spec puts it in front of fetch, like `answerJson`.
 */
type Directory = 'ok' | 'unavailable' | 'reauth';

async function directoryAnswers(page: Page, mode: Directory): Promise<void> {
  await page.addInitScript((initial) => {
    const w = window as unknown as { __directory: string };
    w.__directory = initial;
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const req = input instanceof Request ? input : undefined;
      const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
      const url = new URL(req ? req.url : String(input), window.location.href);
      if (
        method !== 'GET' ||
        !/\/api\/projects\/[^/]+\/connections\/[^/]+\/provider-users$/.test(url.pathname) ||
        w.__directory === 'ok'
      ) {
        return original(input, init);
      }
      const unavailable = w.__directory === 'unavailable';
      const status = unavailable ? 503 : 409;
      return new Response(
        JSON.stringify({
          type: unavailable ? 'provider-unavailable' : 'provider-reauthorization-required',
          title: unavailable ? 'Service Unavailable' : 'Conflict',
          status,
        }),
        { status, headers: { 'content-type': 'application/problem+json' } },
      );
    };
  }, mode);
}

const setDirectory = (page: Page, mode: Directory): Promise<void> =>
  page.evaluate((m) => {
    (window as unknown as { __directory: string }).__directory = m;
  }, mode);

test.describe('add a mapping (BR-1, BR-2)', () => {
  test('TC-1.1: picking a GitHub user and a person saves, closes the dialog, toasts and lists the row', async ({
    page,
  }) => {
    await page.goto(peopleOf(EMPTY));
    await expect(page.getByText('No provider users mapped yet')).toBeVisible();
    const dialog = await openAdd(page);
    await pickGithubUser(dialog, page, 'dana-lee');
    await pickPerson(dialog, page, 'Bob');
    await dialog.getByRole('button', { name: 'Save' }).click();

    await expect(addDialog(page)).toHaveCount(0);
    await expect(page.getByText('Mapped @dana-lee to Bob.')).toBeVisible();
    const row = page.getByRole('row').filter({ hasText: '@dana-lee' });
    await expect(row).toContainText('id 9150633');
    await expect(row).toContainText('Bob');
  });

  test('TC-1.2: a second mapping is listed beside the existing ones', async ({ page }) => {
    await page.goto(peopleOf(HARBOR));
    await expect(loginText(page, 'kim-hale')).toBeVisible();
    const dialog = await openAdd(page);
    await pickGithubUser(dialog, page, 'dana-lee');
    await pickPerson(dialog, page, 'Bob');
    await dialog.getByRole('button', { name: 'Save' }).click();

    await expect(page.getByText('Mapped @dana-lee to Bob.')).toBeVisible();
    await expect(loginText(page, 'dana-lee')).toBeVisible();
    for (const login of ['@kim-hale', '@jordan-wu', '@mira-chen', '@lee-park-dev']) {
      await expect(page.getByText(login, { exact: true })).toBeVisible();
    }
  });

  test('TC-2.1: the picker lists the connection users and typing narrows them', async ({ page }) => {
    await page.goto(peopleOf(EMPTY));
    const dialog = await openAdd(page);
    const picker = dialog.getByRole('combobox', { name: /GitHub user/ });
    await picker.click();
    const options = page.getByRole('option');
    await expect(options.first()).toBeVisible();
    // The directory holds more than 50 users (9 named ones and 55 members); the picker lists at most 50.
    await expect.poll(() => options.count()).toBeGreaterThan(8);
    expect(await options.count()).toBeLessThanOrEqual(50);
    await expect(page.getByRole('option', { name: /dana-lee/ })).toBeVisible();

    await picker.fill('priya');
    await expect(page.getByRole('option', { name: /priya-n/ })).toBeVisible();
    await expect(page.getByRole('option', { name: /dana-lee/ })).toHaveCount(0);
    await expect(options).toHaveCount(1);
  });

  test('TC-2.2: a typed login is looked up, picked, and saved', async ({ page }) => {
    await page.goto(peopleOf(EMPTY));
    const dialog = await openAdd(page);
    await dialog.getByRole('button', { name: 'Enter a login or id' }).click();
    await dialog.getByRole('textbox', { name: /GitHub login or id/ }).fill('priya-n');
    await dialog.getByRole('button', { name: 'Look up' }).click();
    await expect(dialog.getByRole('combobox', { name: /GitHub user/ })).toHaveValue(/priya-n/);
    await pickPerson(dialog, page, 'Bob');
    await dialog.getByRole('button', { name: 'Save' }).click();

    await expect(page.getByText('Mapped @priya-n to Bob.')).toBeVisible();
    const row = page.getByRole('row').filter({ hasText: '@priya-n' });
    await expect(row).toContainText('id 9022417');
  });

  test('TC-2.3: the create request carries the provider user id and the user id, no label; the row shows the login', async ({
    page,
  }) => {
    await page.goto(peopleOf(EMPTY));
    const dialog = await openAdd(page);
    await pickGithubUser(dialog, page, 'dana-lee');
    await pickPerson(dialog, page, 'Bob');
    const created = page.waitForRequest((r) => r.method() === 'POST' && MAPPINGS.test(new URL(r.url()).pathname));
    await dialog.getByRole('button', { name: 'Save' }).click();

    const body: unknown = (await created).postDataJSON();
    expect(body).toEqual({ providerUserId: '9150633', userId: BOB });
    expect(Object.keys(body as Record<string, unknown>).sort()).toEqual(['providerUserId', 'userId']);
    await expect(page.getByRole('row').filter({ hasText: '@dana-lee' })).toBeVisible();
  });
});

test.describe('refused saves (BR-3, BR-5)', () => {
  test('TC-3.1: a GitHub user already mapped is refused, naming who, and adds no row', async ({ page }) => {
    await page.goto(peopleOf(HARBOR));
    await expect(loginText(page, 'kim-hale')).toBeVisible();
    const dialog = await openAdd(page);
    await pickGithubUser(dialog, page, 'kim-hale');
    await pickPerson(dialog, page, 'Bob');
    await dialog.getByRole('button', { name: 'Save' }).click();

    await expect(dialog.getByText('That GitHub user is already mapped to Kim Hale.')).toBeVisible();
    await expect(loginText(page, 'kim-hale')).toHaveCount(1);
  });

  test('TC-3.2: one person can hold a second GitHub user', async ({ page }) => {
    await page.goto(peopleOf(EMPTY));
    for (const login of ['dana-lee', 'priya-n']) {
      const dialog = await openAdd(page);
      await pickGithubUser(dialog, page, login);
      await pickPerson(dialog, page, 'Bob');
      await dialog.getByRole('button', { name: 'Save' }).click();
      await expect(page.getByText(`Mapped @${login} to Bob.`)).toBeVisible();
      await expect(addDialog(page)).toHaveCount(0);
    }
    await expect(page.getByRole('row').filter({ hasText: '@dana-lee' })).toContainText('Bob');
    await expect(page.getByRole('row').filter({ hasText: '@priya-n' })).toContainText('Bob');
  });

  test('TC-5.1: saving an empty dialog shows both field errors and adds no row', async ({ page }) => {
    await page.goto(peopleOf(EMPTY));
    const dialog = await openAdd(page);
    await dialog.getByRole('button', { name: 'Save' }).click();

    await expect(dialog.getByText('Choose a GitHub user.')).toBeVisible();
    await expect(dialog.getByText('Choose an Agent Desk user.')).toBeVisible();
    await expect(page.getByRole('row')).toHaveCount(0);
  });

  test('TC-5.2: a person who is no longer a member is refused on the Agent Desk user field', async ({ page }) => {
    await answerJson(page, [
      {
        method: 'POST',
        path: MAPPINGS.source,
        status: 422,
        body: {
          type: 'validation',
          title: 'Unprocessable Entity',
          status: 422,
          errors: [{ pointer: '/userId', detail: 'user_not_member' }],
        },
      },
    ]);
    await page.goto(peopleOf(EMPTY));
    const dialog = await openAdd(page);
    await pickGithubUser(dialog, page, 'dana-lee');
    await pickPerson(dialog, page, 'Bob');
    await dialog.getByRole('button', { name: 'Save' }).click();

    await expect(dialog.getByText('That person is not a member of this organization.')).toBeVisible();
    await expect(loginText(page, 'dana-lee')).toHaveCount(0);
  });

  test('TC-5.3: a typed id of 255 characters goes to the server; 256 gives a field error and no request', async ({
    page,
  }) => {
    await page.goto(peopleOf(EMPTY));
    const dialog = await openAdd(page);
    await dialog.getByRole('button', { name: 'Enter a login or id' }).click();
    const typed = dialog.getByRole('textbox', { name: /GitHub login or id/ });
    await pickPerson(dialog, page, 'Bob');

    const posted: number[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && MAPPINGS.test(new URL(r.url()).pathname)) {
        posted.push(String((r.postDataJSON() as { providerUserId: string }).providerUserId).length);
      }
    });

    await typed.fill('7'.repeat(256));
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog.getByText(/at most 255 characters/)).toBeVisible();
    expect(posted).toEqual([]);

    await typed.fill('7'.repeat(255));
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog.getByText(/at most 255 characters/)).toHaveCount(0);
    await expect.poll(() => posted).toEqual([255]);
  });
});

test.describe('remove a mapping (BR-6)', () => {
  test('TC-6.1: confirming removes the row and says so', async ({ page }) => {
    await answerRequest(page, {
      method: 'DELETE',
      path: /\/api\/projects\/[^/]+\/connections\/[^/]+\/user-mappings\/[^/]+$/.source,
      times: 1,
      hold: true,
    });
    await page.goto(peopleOf(HARBOR));
    await expect(loginText(page, 'kim-hale')).toBeVisible();
    await page.getByRole('button', { name: 'Remove the mapping for @kim-hale' }).click();
    const confirm = page.getByRole('dialog', { name: 'Remove the mapping for @kim-hale?' });
    await expect(confirm.getByText('Comments from this GitHub account stop starting runs.')).toBeVisible();
    await confirm.getByRole('button', { name: 'Remove' }).click();

    // While the request is in flight the button is busy and the row is still there.
    await expect(confirm.getByRole('button', { name: 'Removing…' })).toBeVisible();
    await expect(loginText(page, 'kim-hale')).toBeVisible();
    await page.evaluate(() => (window as unknown as { __releaseHeldRequest(): void }).__releaseHeldRequest());

    await expect(page.getByText('Removed the mapping for @kim-hale.')).toBeVisible();
    await expect(loginText(page, 'kim-hale')).toHaveCount(0);
    await expect(loginText(page, 'jordan-wu')).toBeVisible();
  });

  test('TC-6.2: Cancel keeps the row', async ({ page }) => {
    await page.goto(peopleOf(HARBOR));
    await expect(loginText(page, 'kim-hale')).toBeVisible();
    await page.getByRole('button', { name: 'Remove the mapping for @kim-hale' }).click();
    const confirm = page.getByRole('dialog', { name: 'Remove the mapping for @kim-hale?' });
    await confirm.getByRole('button', { name: 'Cancel' }).click();

    await expect(confirm).toHaveCount(0);
    await expect(loginText(page, 'kim-hale')).toBeVisible();
  });
});

test.describe('who sees the page (BR-8, BR-32)', () => {
  test('TC-8.1: a lower role that reads Connections has no Provider users action, and the URL shows the no-access page', async ({
    page,
  }) => {
    await answerJson(page, [{ path: '/api/me/access$', body: access(['connection:read']) }]);
    await page.goto(CONNECTIONS);
    await expect(page.getByRole('listitem', { name: 'GitHub connection' }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Actions for GitHub connection' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Provider users' })).toHaveCount(0);

    await page.goto(peopleOf(HARBOR));
    await expectNoAccess(page);
  });

  test('TC-8.1: a member, who cannot read Connections either, gets the no-access page at the URL', async ({ page }) => {
    await seedShell(page, 'unfinishedAsMember');
    await page.goto(peopleOf(HARBOR));
    await expectNoAccess(page);
  });

  test('TC-8.2: an admin opens the list with Add mapping and Remove', async ({ page }) => {
    await seedShell(page, 'unfinishedAsAdmin');
    await page.goto(CONNECTIONS);
    await page.getByRole('button', { name: 'Actions for GitHub connection' }).first().click();
    await page.getByRole('button', { name: 'Provider users' }).click();

    await expect(page.getByRole('heading', { level: 1, name: 'Provider users' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add mapping' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Remove the mapping for @/ }).first()).toBeVisible();
  });

  test('TC-32.1: a connection with no mappings shows the empty state with Add mapping', async ({ page }) => {
    await page.goto(peopleOf(EMPTY));
    await expect(page.getByRole('heading', { name: 'No provider users mapped yet' })).toBeVisible();
    await expect(page.getByText(/Comments from unmapped accounts start no runs/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add mapping' }).first()).toBeVisible();
  });

  test('TC-32.2: a holder of read only sees the empty state without Add mapping', async ({ page }) => {
    await answerJson(page, [
      {
        path: '/api/me/access$',
        body: {
          userId: 'user-alice',
          platformAdmin: false,
          assignments: [
            {
              roleKey: 'mapping-reader',
              scope: { type: 'org' },
              permissions: [
                { permission: 'connection:read', condition: 'any' },
                { permission: 'connection-user-mapping:read', condition: 'any' },
              ],
            },
          ],
        },
      },
    ]);
    await page.goto(peopleOf(EMPTY));
    await expect(page.getByRole('heading', { name: 'No provider users mapped yet' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add mapping' })).toHaveCount(0);
  });
});

test.describe('BR-26: Provider users open from the connection and apply to it only', () => {
  test('TC-26.1: Provider users on the row opens that connection’s page, its crumb leads back, and its mappings show', async ({
    page,
  }) => {
    await page.goto(CONNECTIONS);
    const row = page
      .getByRole('region', { name: 'Connections list' })
      .getByRole('listitem', { name: 'GitHub connection' });
    await row.filter({ hasText: 'harbor-labs' }).getByRole('button', { name: 'Actions for GitHub connection' }).click();
    await page.getByRole('button', { name: 'Provider users' }).click();

    await expect(page).toHaveURL(new RegExp(`${peopleOf(HARBOR)}$`));
    await expect(page.getByRole('heading', { level: 1, name: 'Provider users' })).toBeVisible();
    await expect(loginText(page, 'kim-hale')).toBeVisible();
    await expect(loginText(page, 'jordan-wu')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Connections', exact: true }).first()).toHaveAttribute(
      'href',
      CONNECTIONS,
    );
  });

  test('TC-26.2: a mapping added on the first connection shows there only, not on the second', async ({ page }) => {
    await page.goto(peopleOf(EMPTY));
    await expect(page.getByText('No provider users mapped yet')).toBeVisible();
    const dialog = await openAdd(page);
    await pickGithubUser(dialog, page, 'dana-lee');
    await pickPerson(dialog, page, 'Bob');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Mapped @dana-lee to Bob.')).toBeVisible();
    await expect(loginText(page, 'dana-lee')).toBeVisible();

    await page.getByRole('link', { name: 'Connections', exact: true }).first().click();
    await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
    const second = page
      .getByRole('region', { name: 'Connections list' })
      .getByRole('listitem', { name: 'GitHub connection' })
      .filter({ hasText: 'harbor-labs' });
    await second.getByRole('button', { name: 'Actions for GitHub connection' }).click();
    await page.getByRole('button', { name: 'Provider users' }).click();

    await expect(page).toHaveURL(new RegExp(`${peopleOf(HARBOR)}$`));
    await expect(loginText(page, 'kim-hale')).toBeVisible();
    await expect(loginText(page, 'dana-lee')).toHaveCount(0);
  });
});

test.describe('the member list fails (BR-31)', () => {
  test('TC-31.1: a 503 shows "could not be reached" with Retry', async ({ page }) => {
    await directoryAnswers(page, 'unavailable');
    await page.goto(peopleOf(EMPTY));
    const dialog = await openAdd(page);
    await expect(dialog.getByText('GitHub could not be reached. Try again.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Retry' })).toBeVisible();
  });

  test('TC-31.2: with the list down, a typed login still saves', async ({ page }) => {
    await directoryAnswers(page, 'unavailable');
    await page.goto(peopleOf(EMPTY));
    const dialog = await openAdd(page);
    await expect(dialog.getByText('GitHub could not be reached. Try again.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Enter a login or id' }).click();
    await dialog.getByRole('textbox', { name: /GitHub login or id/ }).fill('dana-lee');
    await dialog.getByRole('button', { name: 'Look up' }).click();
    await pickPerson(dialog, page, 'Bob');
    await dialog.getByRole('button', { name: 'Save' }).click();

    await expect(page.getByText('Mapped @dana-lee to Bob.')).toBeVisible();
    await expect(page.getByRole('row').filter({ hasText: '@dana-lee' })).toBeVisible();
  });

  test('TC-31.3: once the list answers, Retry shows the users', async ({ page }) => {
    await directoryAnswers(page, 'unavailable');
    await page.goto(peopleOf(EMPTY));
    const dialog = await openAdd(page);
    await expect(dialog.getByText('GitHub could not be reached. Try again.')).toBeVisible();
    await setDirectory(page, 'ok');
    await dialog.getByRole('button', { name: 'Retry' }).click();

    await expect(dialog.getByText('GitHub could not be reached. Try again.')).toHaveCount(0);
    await dialog.getByRole('combobox', { name: /GitHub user/ }).click();
    await expect(page.getByRole('option', { name: /dana-lee/ })).toBeVisible();
  });

  test('TC-31.4: a 409 shows the reconnect banner with a link to Connections', async ({ page }) => {
    await directoryAnswers(page, 'reauth');
    await page.goto(peopleOf(EMPTY));
    const dialog = await openAdd(page);
    await expect(dialog.getByText('GitHub no longer accepts this connection.')).toBeVisible();
    await expect(dialog.getByText('Reconnect it in Connections, then map users.')).toBeVisible();
    await expect(dialog.getByRole('link', { name: 'Open Connections' })).toHaveAttribute('href', CONNECTIONS);
  });
});
