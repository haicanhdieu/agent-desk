import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { server } from '@/mocks/msw/node';
import { scenarios } from '@/mocks/msw/scenarios';
import { renderRoute } from '@/test/renderRoute';
import type { LoginScenario } from '@/mocks/msw/loginMethods';

// Real route and the real guard of the platform shell; only the data behind the API is the mock.
const ready = () => screen.findByRole('heading', { level: 1, name: 'Login methods' });
const asAdmin = (name: LoginScenario) => () => {
  scenarios.platform('platformAdminOrgs');
  scenarios.loginMethods(name);
};
const rowOf = (name: string): HTMLElement => {
  const row = screen.getAllByRole('row').find((r) => within(r).queryAllByText(name).length > 0);
  if (!row) throw new Error(`no row for ${name}`);
  return row;
};
type User = { click: (e: Element) => Promise<void>; type: (e: Element, text: string) => Promise<void> };

async function openAddDialog(user: User, trigger = 'Add login method') {
  await user.click(screen.getByRole('button', { name: trigger }));
  return screen.findByRole('dialog', { name: 'Add login method' });
}

async function pickPlugin(user: User, dialog: HTMLElement, plugin: string) {
  await user.click(within(dialog).getByRole('radio', { name: new RegExp(plugin) }));
  await user.click(within(dialog).getByRole('button', { name: 'Continue' }));
}

const recordWrites = () => {
  const writes: { method: string; url: string; body: unknown }[] = [];
  server.events.on('request:start', ({ request }) => {
    if (request.method === 'GET' || !request.url.includes('/login-methods')) return;
    void request
      .clone()
      .text()
      .then((text) => writes.push({ method: request.method, url: request.url, body: text ? JSON.parse(text) : null }));
  });
  return writes;
};

describe('Platform Login methods page', () => {
  it('lists methods with name, type, status and updated', async () => {
    await renderRoute('/platform/login-methods', { scenario: asAdmin('several') });
    await ready();
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(
      expect.arrayContaining(['Name', 'Type', 'Status', 'Updated']),
    );
    const acme = rowOf('Acme SSO');
    expect(await within(acme).findByText('OpenID Connect')).toBeInTheDocument();
    expect(within(acme).getByText('Enabled')).toBeInTheDocument();
    expect(within(acme).getByTitle(/2026/)).toBeInTheDocument();
    expect(within(rowOf('Google Workspace')).getByText('Disabled')).toBeInTheDocument();
  });

  it('empty state offers Add login method', async () => {
    const { user } = await renderRoute('/platform/login-methods', { scenario: asAdmin('first-run') });
    await ready();
    expect(await screen.findByText('No login methods yet')).toBeInTheDocument();
    const dialog = await openAddDialog(user);
    expect(within(dialog).getByRole('group', { name: 'Login plugin' })).toBeInTheDocument();
  });

  it('forbidden shows You do not have access', async () => {
    await renderRoute('/platform/login-methods', { scenario: asAdmin('forbidden') });
    expect(await screen.findByRole('heading', { name: "You don't have access" })).toBeInTheDocument();
    expect(screen.getByText('This area is for platform admins.')).toBeInTheDocument();
  });

  it('add: pick a plugin, fill fields, row appears enabled with Login method added', async () => {
    const { user } = await renderRoute('/platform/login-methods', { scenario: asAdmin('first-run') });
    await ready();
    const dialog = await openAddDialog(user);
    await pickPlugin(user, dialog, 'GitHub');
    await user.type(within(dialog).getByLabelText('Name'), 'Company GitHub');
    await user.type(within(dialog).getByLabelText('Client ID'), 'Iv1.abc');
    await user.type(within(dialog).getByLabelText('Client secret'), 'shh-not-real');
    await user.click(within(dialog).getByRole('button', { name: 'Add login method' }));
    expect(await screen.findByText('Login method added')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(within(rowOf('Company GitHub')).getByText('Enabled')).toBeInTheDocument();
  });

  it('add: the callback URL to register is the API template with the slug filled in', async () => {
    const template = 'https://desk.acme.test/auth/callback/{slug}';
    const { loginPluginDtos } = await import('@/mocks/dto/loginMethods');
    server.use(
      http.get('/api/platform/login-plugins', () =>
        HttpResponse.json(loginPluginDtos.map((p) => ({ ...p, callbackUrl: template }))),
      ),
    );
    const { user } = await renderRoute('/platform/login-methods', { scenario: asAdmin('first-run') });
    await ready();
    const dialog = await openAddDialog(user);
    await pickPlugin(user, dialog, 'GitHub');
    expect(within(dialog).getByText('https://desk.acme.test/auth/callback/github')).toBeInTheDocument();
    const slug = within(dialog).getByLabelText('Slug');
    await user.clear(slug);
    await user.type(slug, 'github-two');
    expect(within(dialog).getByText('https://desk.acme.test/auth/callback/github-two')).toBeInTheDocument();
  });

  it('names the field and saves nothing on a missing field', async () => {
    const { user } = await renderRoute('/platform/login-methods', { scenario: asAdmin('first-run') });
    await ready();
    const writes = recordWrites();
    const dialog = await openAddDialog(user);
    await pickPlugin(user, dialog, 'GitHub');
    await user.type(within(dialog).getByLabelText('Name'), 'Company GitHub');
    await user.type(within(dialog).getByLabelText('Client ID'), 'Iv1.abc');
    await user.click(within(dialog).getByRole('button', { name: 'Add login method' }));
    expect(await within(dialog).findByText('Client secret is required.')).toBeInTheDocument();
    expect(writes).toEqual([]);
    expect(screen.queryByText('Login method added')).toBeNull();
  });

  it('name taken shows A login method with this name already exists.', async () => {
    const { user } = await renderRoute('/platform/login-methods', { scenario: asAdmin('several') });
    await ready();
    const dialog = await openAddDialog(user);
    await pickPlugin(user, dialog, 'GitHub');
    await user.type(within(dialog).getByLabelText('Name'), 'Acme SSO');
    const slug = within(dialog).getByLabelText('Slug');
    await user.type(slug, '-two');
    await user.type(within(dialog).getByLabelText('Client ID'), 'Iv1.abc');
    await user.type(within(dialog).getByLabelText('Client secret'), 'shh-not-real');
    await user.click(within(dialog).getByRole('button', { name: 'Add login method' }));
    expect(await within(dialog).findByText('A login method with this name already exists.')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Add login method' })).toBeInTheDocument();
  });

  it('edit keeps a blank secret and shows Stored', async () => {
    const { user } = await renderRoute('/platform/login-methods', { scenario: asAdmin('several') });
    await ready();
    const writes = recordWrites();
    await user.click(within(rowOf('GitHub')).getByRole('button', { name: 'Edit GitHub' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit login method' });
    expect(within(dialog).getByText('Stored')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Slug')).toHaveAttribute('readonly');
    const name = within(dialog).getByLabelText('Name');
    await user.type(name, ' 2');
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText('GitHub 2')).toBeInTheDocument();
    const patch = writes.find((w) => w.method === 'PATCH');
    expect(patch?.body).toEqual({ name: 'GitHub 2', config: { clientId: 'Iv1.8a61f9b3a7aba766' } });
    await user.click(within(rowOf('GitHub 2')).getByRole('button', { name: 'Edit GitHub 2' }));
    const again = await screen.findByRole('dialog', { name: 'Edit login method' });
    expect(within(again).getByText('Stored')).toBeInTheDocument();
  });

  it('disable of the last enabled method shows the refusal banner with the request id', async () => {
    const { user } = await renderRoute('/platform/login-methods', { scenario: asAdmin('one') });
    await ready();
    await user.click(within(rowOf('GitHub')).getByRole('button', { name: 'Disable GitHub' }));
    expect(await screen.findByText('Could not disable GitHub')).toBeInTheDocument();
    expect(screen.getByText(/It is the last enabled method\. Enable another one first\./)).toBeInTheDocument();
    expect(screen.getByText(/Request ID: \S+/)).toBeInTheDocument();
    expect(within(rowOf('GitHub')).getByText('Enabled')).toBeInTheDocument();
  });

  it('names the method and the rule when the API refuses a disable or a remove with its own 409 wording', async () => {
    const conflict = (detail: string) =>
      HttpResponse.json(
        { type: 'about:blank', title: 'Conflict', status: 409, detail, requestId: 'req-409' },
        { status: 409, headers: { 'content-type': 'application/problem+json' } },
      );
    server.use(
      http.patch('/api/platform/login-methods/:id', () => conflict('Cannot disable the last enabled login method')),
      http.delete('/api/platform/login-methods/:id', () => conflict('Cannot delete the last enabled login method')),
    );
    const { user } = await renderRoute('/platform/login-methods', { scenario: asAdmin('one') });
    await ready();
    await user.click(within(rowOf('GitHub')).getByRole('button', { name: 'Disable GitHub' }));
    expect(await screen.findByText('Could not disable GitHub')).toBeInTheDocument();
    expect(screen.getByText(/It is the last enabled method\. Enable another one first\./)).toBeInTheDocument();
    expect(screen.getByText(/Request ID: req-409/)).toBeInTheDocument();

    await user.click(within(rowOf('GitHub')).getByRole('button', { name: 'Remove GitHub' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByText('Could not remove GitHub')).toBeInTheDocument();
  });

  it('remove asks to confirm and cancel keeps the row', async () => {
    const { user } = await renderRoute('/platform/login-methods', { scenario: asAdmin('several') });
    await ready();
    const writes = recordWrites();
    await user.click(within(rowOf('Acme SSO')).getByRole('button', { name: 'Remove Acme SSO' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remove Acme SSO?' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(rowOf('Acme SSO')).toBeInTheDocument();
    expect(writes).toEqual([]);
  });
});
