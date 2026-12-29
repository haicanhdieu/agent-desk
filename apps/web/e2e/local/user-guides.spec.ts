import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { ProviderDto } from '@agentdesk/contracts';
import {
  API,
  asPlatformAdmin,
  createBareProject,
  createOrg,
  inviteAndSignIn,
  ok,
  openAddConnector,
  openConnections,
  platformAdminContext,
} from './helpers';

/*
 * Local end-to-end for the plugin setup guides served by the real API (spec 2026-12-29-plugin-user-guides: TC-5.6,
 * TC-6.1 to TC-6.5, TC-10.13, TC-10.14). Each test adds nothing: it only opens forms and guides.
 * TC-5.6, TC-6.1 and TC-6.2 need the GitHub plugins (`PROVIDER_PLUGINS=github-code,github-board` plus the
 * `.env.example` list) and always run: on a stack without them they fail. Nothing is ever submitted to GitHub
 * (docs/runbooks/tests-and-e2e.md §3a).
 */
test.setTimeout(120_000);

/** The stack's public address: `PUBLIC_ORIGIN`, or the address the browser uses. No trailing slash. */
function publicOrigin(baseURL: string | undefined): string {
  return new URL(z.url().parse(process.env['PUBLIC_ORIGIN'] ?? baseURL)).origin;
}

/** The first paragraph of a Claude Code guide in the repo: what the running API has to serve. */
function firstParagraph(file: string): string {
  const text = readFileSync(
    new URL(`../../../../plugins/claude-agent/docs/user-guides/${file}`, import.meta.url),
    'utf8',
  );
  const sentence = text.split('\n').find((line) => line !== '' && !line.startsWith('#'));
  // Up to the first mark the rendered guide drops.
  return z.string().min(20).parse(sentence?.split(/[*`[]/)[0]?.trim());
}

const tag = randomBytes(4).toString('hex');
let slug = '';
let projectId = '';
let context: BrowserContext | undefined;
let page: Page;

test.beforeAll(async ({ browser, request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`scripts/runner-stack.sh up\``).toBe(true);
  const pa = await asPlatformAdmin();
  const ownerContext = await browser.newContext();
  try {
    slug = `guides-${tag}`;
    const org = await createOrg(pa, `Guides ${tag}`, slug);
    const owner = await ownerContext.newPage();
    await inviteAndSignIn(owner, pa, org.id, `guides-owner-${tag}`, 'owner', { type: 'org' });
    ({ projectId } = await createBareProject(owner));
    context = await browser.newContext();
    page = await context.newPage();
    await inviteAndSignIn(page, pa, org.id, `guides-admin-${tag}`, 'admin', {
      type: 'project',
      projectIds: [projectId],
    });
  } finally {
    await ownerContext.close();
    await pa.dispose();
  }
});

test.afterAll(async () => {
  await context?.close();
});

const guideButton = (scope: Locator): Locator => scope.getByRole('button', { name: 'Read the setup guide' });

/** Presses "Read the setup guide" in `scope` and returns the guide's text region once the dialog titled `title` shows it. */
async function openGuide(target: Page, scope: Locator, title: string): Promise<Locator> {
  await guideButton(scope).click();
  const body = target.getByRole('dialog', { name: title, exact: true }).getByRole('region', { name: 'Guide' });
  await expect(body.getByRole('heading').first()).toBeVisible({ timeout: 30_000 });
  return body;
}

/** No placeholder is left, and no address has `//` after its host. */
async function expectFilled(body: Locator): Promise<void> {
  const text = await body.innerText();
  expect(text).not.toContain('<PUBLIC_ORIGIN>');
  expect(text).not.toMatch(/https?:\/\/[^\s/]+\/\//);
}

/** Every address of this deployment in the guide is the public one (its host and port appear in no other form). */
async function expectOnlyPublicAddress(body: Locator, origin: string): Promise<void> {
  const { host } = new URL(origin);
  const text = await body.innerText();
  expect(text.split(host).length).toBe(text.split(origin).length);
  // No bare trailing slash: a slash after the address has to start a path.
  const escaped = origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  expect(text).not.toMatch(new RegExp(`${escaped}/(?!\\.?[\\w~%<-])`));
}

/**
 * The Add connector pane of the project, with `plugin` picked. `heading` is the title of the form that opens: a connector
 * form names its plugin, the agent form does not.
 */
async function pickPlugin(plugin: string, heading = plugin): Promise<Locator> {
  await openConnections(page, slug, projectId);
  const pane = await openAddConnector(page);
  // A click, not a check: the pane moves on at once, so the radio is gone before a check could read it back.
  await pane.getByRole('radio', { name: plugin, exact: true }).click();
  await expect(pane.getByRole('heading', { level: 2 })).toContainText(heading);
  return pane;
}

test.describe('GitHub connection guides', () => {
  test.beforeEach(async () => {
    const providers = z.array(ProviderDto).parse(await ok(await page.request.get('/api/providers'), 200, 'providers'));
    expect(
      providers.map((p) => p.id),
      'the stack needs the GitHub add-ons: github-code,github-board in PROVIDER_PLUGINS',
    ).toContain('github');
  });

  test('TC-5.6: the GitHub App fields show the connections callback URL with Copy', async ({ baseURL }) => {
    const pane = await pickPlugin('GitHub');
    await pane.getByRole('radio', { name: /^GitHub App/ }).check();
    await pane.getByRole('button', { name: 'Continue', exact: true }).click();

    await expect(pane.getByText('Callback URL', { exact: true })).toBeVisible();
    await expect(
      pane.getByText(`${publicOrigin(baseURL)}/api/connections/github/callback`, { exact: true }),
    ).toBeVisible();
    await expect(pane.getByRole('button', { name: 'Copy Callback URL' })).toBeVisible();
  });

  test('TC-6.1: the GitHub App guide reads the public address', async ({ baseURL }) => {
    const origin = publicOrigin(baseURL);
    const pane = await pickPlugin('GitHub');
    await pane.getByRole('radio', { name: /^GitHub App/ }).check();

    const body = await openGuide(page, pane, 'GitHub setup guide: GitHub App');

    await expect(
      body
        .getByRole('row', { name: /^Homepage URL/ })
        .getByRole('cell')
        .nth(1),
    ).toHaveText(origin);
    await expect(body).toContainText(`${origin}/api/connections/github/callback`);
    await expectFilled(body);
    await expectOnlyPublicAddress(body, origin);
  });

  test('TC-6.2: the personal access token guide has no placeholder', async ({ baseURL }) => {
    const pane = await pickPlugin('GitHub');
    await pane.getByRole('radio', { name: /^Personal access token/ }).check();

    const body = await openGuide(page, pane, 'GitHub setup guide: Personal access token');

    await expectFilled(body);
    await expectOnlyPublicAddress(body, publicOrigin(baseURL));
  });
});

test.describe('Claude Code guides', () => {
  for (const c of [
    { id: 'TC-6.3', choice: 'Subscription token' },
    { id: 'TC-6.4', choice: 'API key' },
  ] as const) {
    test(`${c.id}: the ${c.choice} guide has no placeholder`, async ({ baseURL }) => {
      const pane = await pickPlugin('Claude Code', 'Add agent');
      await pane.getByRole('radio', { name: c.choice }).click();

      const body = await openGuide(page, pane, `Claude Code setup guide: ${c.choice}`);

      await expectFilled(body);
      await expectOnlyPublicAddress(body, publicOrigin(baseURL));
    });
  }

  for (const c of [
    { id: 'TC-10.13', choice: 'Subscription token', file: 'connect-claude-code-subscription.md' },
    { id: 'TC-10.14', choice: 'API key', file: 'connect-claude-code-api-key.md' },
  ] as const) {
    test(`${c.id}: the running API serves the ${c.choice} guide`, async () => {
      const pane = await pickPlugin('Claude Code', 'Add agent');
      await pane.getByRole('radio', { name: c.choice }).click();

      const body = await openGuide(page, pane, `Claude Code setup guide: ${c.choice}`);

      await expect(body).toContainText(firstParagraph(c.file));
      await expect(body).toContainText('Add your agent');
      await expect(body).toContainText('Credential type');
    });
  }
});

test('Regression: the served OpenCode credentials file guide keeps deleting the file as its own step', async () => {
  const pane = await pickPlugin('OpenCode', 'Add agent');
  await pane.getByRole('radio', { name: 'Credentials file' }).click();

  const body = await openGuide(page, pane, 'OpenCode setup guide: Credentials file');

  await expect(body.getByRole('listitem').filter({ hasText: /^Delete the file from your machine/ })).toHaveCount(1);
  await expect(body).toContainText('There is no Name or Account label field there.');
});

test('TC-6.5: the GitHub sign-in guide gives the redirect URL on the public address', async ({ browser, baseURL }) => {
  const origin = publicOrigin(baseURL);
  const platform = await platformAdminContext(browser);
  try {
    const admin = await platform.newPage();
    await admin.goto('/platform/login-methods');
    await admin.getByRole('button', { name: 'Add login method' }).first().click();
    const form = admin.getByRole('dialog', { name: 'Add login method', exact: true });
    await form.getByRole('radio', { name: 'GitHub', exact: true }).check({ force: true });
    await form.getByRole('button', { name: 'Continue', exact: true }).click();

    const body = await openGuide(admin, form, 'GitHub setup guide');

    await expect(body).toContainText(`${origin}/auth/callback/`);
    await expectFilled(body);
    await expectOnlyPublicAddress(body, origin);
  } finally {
    await platform.close();
  }
});

for (const c of [
  { name: 'GitLab', path: ['Edit profile', 'Access', 'Applications'] },
  { name: 'Google', path: ['Google Auth Platform', 'Clients'] },
] as const) {
  test(`BR-37: the ${c.name} sign-in form gives the same menu path as its guide`, async ({ browser }) => {
    const platform = await platformAdminContext(browser);
    try {
      const admin = await platform.newPage();
      await admin.goto('/platform/login-methods');
      await admin.getByRole('button', { name: 'Add login method' }).first().click();
      const form = admin.getByRole('dialog', { name: 'Add login method', exact: true });
      await form.getByRole('radio', { name: c.name, exact: true }).check({ force: true });
      await form.getByRole('button', { name: 'Continue', exact: true }).click();

      for (const word of c.path) await expect(form.getByRole('listitem').first()).toContainText(word);
      const body = await openGuide(admin, form, `${c.name} setup guide`);
      for (const word of c.path) await expect(body).toContainText(word);
    } finally {
      await platform.close();
    }
  });
}
