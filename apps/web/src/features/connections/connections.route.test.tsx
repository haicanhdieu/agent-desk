import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { roleFixtures } from '@/mocks/dto/access';
import { connectionShowcase } from '@/mocks/dto/connections';
import { ids } from '@/mocks/dto/ids';
import { providerFixtures } from '@/mocks/dto/providers';
import { mockDb } from '@/mocks/msw/db';
import { server } from '@/mocks/msw/node';
import { scenarios } from '@/mocks/msw/scenarios';
import { renderRoute } from '@/test/renderRoute';
import { redirects } from './mutations';

const PATH = '/o/acme/settings/connections';
const FORBIDDEN = { level: 1, name: "You don't have access" } as const;

afterEach(() => vi.restoreAllMocks());

/** Paths the app requests while a test runs (API calls only). */
let seen: string[] = [];
const listener = ({ request }: { request: Request }) => {
  const url = new URL(request.url);
  if (url.pathname.startsWith('/api/')) seen.push(`${request.method} ${url.pathname}`);
};
afterEach(() => server.events.removeListener('request:start', listener));

const open = (role: 'owner' | 'orgAdmin' | 'member' | 'viewer', path = PATH, seed?: () => void) => {
  seen = [];
  server.events.on('request:start', listener);
  return renderRoute(path, {
    scenario: () => {
      scenarios.onboarding(role);
      seed?.();
    },
  });
};

/** The acme seat as a role that reads connections but cannot create them (a fixture role, not a built-in one). */
const asReader = () => {
  const seat = mockDb.state.memberships.find((m) => m.userId === ids.user.alice && m.orgId === ids.org.acme);
  if (!seat) throw new Error('no acme seat');
  seat.roleKey = 'project-creator';
};

const heading = () => screen.findByRole('heading', { level: 1, name: 'Connections' });
const cardOf = (name: string): HTMLElement => {
  const available = screen.getByRole('region', { name: 'Available tools' });
  const card = within(available).getByText(name, { selector: 'b' }).closest('li');
  if (!card) throw new Error(`no card for ${name}`);
  return card;
};

describe('org Connections page', () => {
  it('lists installed providers and connections', async () => {
    await open('owner');
    await heading();
    const connected = screen.getByRole('region', { name: 'Connected' });
    expect(within(connected).getByRole('listitem', { name: 'GitHub connection' })).toHaveTextContent('acme-co');
    const available = screen.getByRole('region', { name: 'Available tools' });
    for (const p of providerFixtures) expect(within(available).getByText(p.displayName)).toBeInTheDocument();
    expect(within(available).getAllByRole('button', { name: 'Connect' })).toHaveLength(providerFixtures.length);
  });

  it('hides Connect without connection:create', async () => {
    await open('owner', PATH, asReader);
    await heading();
    expect(screen.getByRole('listitem', { name: 'GitHub connection' })).toHaveTextContent('acme-co');
    expect(screen.queryByRole('button', { name: 'Connect' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reconnect' })).not.toBeInTheDocument();
  });

  it('shows the forbidden state without connection:read', async () => {
    await open('member');
    expect(await screen.findByRole('heading', FORBIDDEN)).toBeInTheDocument();
    expect(seen.filter((p) => /\/api\/(connections|providers)/.test(p))).toEqual([]);
  });

  it('shows the forbidden state when the API refuses the list', async () => {
    server.use(
      http.get('*/api/connections', () => HttpResponse.json({ title: 'Forbidden', status: 403 }, { status: 403 })),
    );
    await open('owner');
    expect(await screen.findByRole('heading', FORBIDDEN)).toBeInTheDocument();
  });

  it('the tab sits after Invitations', async () => {
    await open('owner');
    await heading();
    const menu = screen.getByRole('navigation', { name: 'Organization menu' });
    const names = within(menu)
      .getAllByRole('link')
      .map((l) => l.textContent ?? '');
    const at = names.findIndex((n) => n.startsWith('Invitations'));
    expect(at).toBeGreaterThan(-1);
    expect(names[at + 1]).toMatch(/^Connections/);
    expect(within(menu).getByRole('link', { name: /^Connections/ })).toHaveAttribute('aria-current', 'page');
  });

  it('the row menu opens the Provider users page of a working connection', async () => {
    const { user, router } = await open('owner');
    await heading();
    await user.click(screen.getByRole('button', { name: 'Actions for GitHub connection' }));
    await user.click(await screen.findByRole('button', { name: 'Provider users' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Provider users' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(`${PATH}/${ids.connection.acme}/people`);
    expect(screen.queryByRole('heading', { level: 1, name: 'Connections' })).not.toBeInTheDocument();
  });

  it('a connection manager without connection-user-mapping:read gets Reconnect but no Provider users action', async () => {
    const role = {
      id: 'b1000000-0000-4000-8000-0000000000f1',
      key: 'connection-manager',
      name: 'Connection manager',
      builtIn: true,
      assignableScopes: ['org' as const],
      permissions: [
        { permission: 'connection:read' as const, condition: 'any' as const },
        { permission: 'connection:create' as const, condition: 'any' as const },
      ],
    };
    roleFixtures.push(role);
    try {
      const { user } = await open('owner', PATH, () => {
        const seat = mockDb.state.memberships.find((m) => m.userId === ids.user.alice && m.orgId === ids.org.acme);
        if (!seat) throw new Error('no acme seat');
        seat.roleKey = role.key;
      });
      await heading();
      await user.click(screen.getByRole('button', { name: 'Actions for GitHub connection' }));
      expect(await screen.findByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Provider users' })).not.toBeInTheDocument();
    } finally {
      roleFixtures.splice(roleFixtures.indexOf(role), 1);
    }
  });

  it('shows the error state with a retry that loads the list', async () => {
    let fail = true;
    server.use(
      http.get('*/api/connections', () =>
        fail ? HttpResponse.json({ title: 'Internal server error', status: 500 }, { status: 500 }) : undefined,
      ),
    );
    const { user } = await open('owner');
    const retry = await screen.findByRole('button', { name: 'Retry' });
    fail = false;
    await user.click(retry);
    await screen.findByRole('listitem', { name: 'GitHub connection' });
  });

  it('a form error keeps text fields and clears the secret', async () => {
    server.use(
      http.post('*/api/connections/jira', () =>
        HttpResponse.json(
          { title: 'Internal server error', status: 500, requestId: 'req_01JD7Q3M8V2K' },
          { status: 500 },
        ),
      ),
    );
    const { user } = await open('owner');
    await heading();
    await user.click(within(cardOf('Jira')).getByRole('button', { name: 'Connect' }));
    const dialog = await screen.findByRole('dialog', { name: 'Connect Jira' });
    // A single form method opens on its fields.
    await user.type(within(dialog).getByLabelText('Site URL'), 'https://harbor-labs.atlassian.net');
    await user.type(within(dialog).getByLabelText('Email'), 'kim.hale@harborlabs.dev');
    await user.type(within(dialog).getByLabelText('API token'), 's3cret');
    await user.click(within(dialog).getByRole('button', { name: 'Connect' }));

    expect(await within(dialog).findByText('Could not connect to Jira')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Site URL')).toHaveValue('https://harbor-labs.atlassian.net');
    expect(within(dialog).getByLabelText('Email')).toHaveValue('kim.hale@harborlabs.dev');
    expect(within(dialog).getByLabelText('API token')).toHaveValue('');
    // No connection was added.
    expect(screen.queryByRole('listitem', { name: 'Jira connection' })).not.toBeInTheDocument();
  });

  it('shows the declared field errors and sends nothing while a field is wrong', async () => {
    const { user } = await open('owner');
    await heading();
    await user.click(within(cardOf('Jira')).getByRole('button', { name: 'Connect' }));
    const dialog = await screen.findByRole('dialog', { name: 'Connect Jira' });
    await user.type(within(dialog).getByLabelText('Site URL'), 'your-team');
    await user.click(within(dialog).getByRole('button', { name: 'Connect' }));
    expect(
      await within(dialog).findByText('Enter a full URL, like https://your-team.atlassian.net.'),
    ).toBeInTheDocument();
    expect(within(dialog).getByText('Enter an email address.')).toBeInTheDocument();
    expect(within(dialog).getByText('Enter the API token.')).toBeInTheDocument();
    expect(seen).not.toContain('POST /api/connections/jira');
  });

  it('shows the server field errors under their fields', async () => {
    server.use(
      http.post('*/api/connections/jira', () =>
        HttpResponse.json(
          {
            title: 'Validation failed',
            status: 422,
            type: 'urn:agentdesk:problem:validation',
            errors: [{ pointer: '/fields/siteUrl', detail: 'Could not reach that site.' }],
          },
          { status: 422 },
        ),
      ),
    );
    const { user } = await open('owner');
    await heading();
    await user.click(within(cardOf('Jira')).getByRole('button', { name: 'Connect' }));
    const dialog = await screen.findByRole('dialog', { name: 'Connect Jira' });
    await user.type(within(dialog).getByLabelText('Site URL'), 'https://nowhere.example.com');
    await user.type(within(dialog).getByLabelText('Email'), 'kim.hale@harborlabs.dev');
    await user.type(within(dialog).getByLabelText('API token'), 's3cret');
    await user.click(within(dialog).getByRole('button', { name: 'Connect' }));
    expect(await within(dialog).findByText('Could not reach that site.')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Site URL')).toHaveValue('https://nowhere.example.com');
  });

  it('a form connect adds the row and closes the dialog', async () => {
    const { user } = await open('owner');
    await heading();
    await user.click(within(cardOf('Jira')).getByRole('button', { name: 'Connect' }));
    const dialog = await screen.findByRole('dialog', { name: 'Connect Jira' });
    await user.type(within(dialog).getByLabelText('Site URL'), 'https://harbor-labs.atlassian.net');
    await user.type(within(dialog).getByLabelText('Email'), 'kim.hale@harborlabs.dev');
    await user.type(within(dialog).getByLabelText('API token'), 's3cret');
    await user.click(within(dialog).getByRole('button', { name: 'Connect' }));
    expect(await screen.findByRole('listitem', { name: 'Jira connection' })).toHaveTextContent(
      'harbor-labs.atlassian.net',
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    // The list is read again after the write; the row is never added by hand.
    expect(seen.filter((p) => p === 'GET /api/connections').length).toBeGreaterThanOrEqual(2);
  });

  it('a redirect method goes to the URL the API returns', async () => {
    const to = vi.spyOn(redirects, 'to').mockImplementation(() => undefined);
    server.use(
      http.post('*/api/connections/:provider/install', () =>
        HttpResponse.json({ url: 'https://github.invalid/install' }),
      ),
    );
    const { user } = await open('owner');
    await heading();
    await user.click(within(cardOf('GitHub')).getByRole('button', { name: 'Connect' }));
    const dialog = await screen.findByRole('dialog', { name: 'Connect GitHub' });
    await user.click(within(dialog).getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(to).toHaveBeenCalledWith('https://github.invalid/install'));
  });

  it('Reconnect on a form connection opens its fields and makes it work again', async () => {
    const seed = () => mockDb.state.connections.push({ ...connectionShowcase.jiraNeedsReconnect, orgId: ids.org.acme });
    const { user } = await open('owner', PATH, seed);
    await heading();
    const row = await screen.findByRole('listitem', { name: 'Jira connection' });
    await user.click(within(row).getByRole('button', { name: 'Reconnect' }));
    const dialog = await screen.findByRole('dialog', { name: 'Connect Jira' });
    await user.type(within(dialog).getByLabelText('Site URL'), 'https://harbor-labs.atlassian.net');
    await user.type(within(dialog).getByLabelText('Email'), 'kim.hale@harborlabs.dev');
    await user.type(within(dialog).getByLabelText('API token'), 'fresh');
    await user.click(within(dialog).getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() =>
      expect(
        within(screen.getByRole('listitem', { name: 'Jira connection' })).queryByRole('button', { name: 'Reconnect' }),
      ).not.toBeInTheDocument(),
    );
  });

  it('Reconnect on a legacy connection closes the dialog and confirms when the API repairs it in place', async () => {
    const to = vi.spyOn(redirects, 'to').mockImplementation(() => undefined);
    server.use(
      http.post('*/api/connections/:connectionId/reconnect', ({ params }) => {
        const row = mockDb.state.connections.find((c) => c.id === params['connectionId']);
        if (!row) return new HttpResponse(null, { status: 404 });
        row.method = { id: 'app', label: 'GitHub App install' };
        row.webhook = { delivery: 'app_level', available: true, reason: null };
        return HttpResponse.json({ kind: 'connected', connection: row });
      }),
    );
    const seed = () =>
      mockDb.state.connections.push({
        ...connectionShowcase.githubWorking,
        health: 'working',
        method: null,
        webhook: { delivery: 'none', available: false, reason: null },
        orgId: ids.org.acme,
      });
    const { user } = await open('owner', PATH, seed);
    await heading();
    const off = 'Webhooks off: this connection cannot receive them';
    const row = (await screen.findAllByRole('listitem', { name: 'GitHub connection' })).find((li) =>
      within(li).queryByText(off),
    );
    if (!row) throw new Error('no GitHub connection shows Webhooks off');
    const offBefore = screen.getAllByText(off).length;
    await user.click(within(row).getByRole('button', { name: 'Actions for GitHub connection' }));
    await user.click(await screen.findByRole('button', { name: 'Reconnect' }));
    const dialog = await screen.findByRole('dialog', { name: 'Connect GitHub' });
    await user.click(within(dialog).getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await screen.findByText('Connected GitHub.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryAllByText(off)).toHaveLength(offBefore - 1));
    expect(to).not.toHaveBeenCalled();
  });

  it('returning from the provider focuses the heading and announces it in a live banner', async () => {
    await open('owner', `${PATH}?connected=github`);
    const h1 = await heading();
    expect(await screen.findByRole('status')).toHaveTextContent('Connected GitHub.');
    await waitFor(() => expect(h1).toHaveFocus());
  });

  it('a failed return announces it in an alert banner', async () => {
    await open('owner', `${PATH}?connectError=github`);
    await heading();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not connect GitHub.');
  });

  it('reads the lists again when the window gains focus', async () => {
    await open('owner');
    await heading();
    const before = seen.filter((p) => p === 'GET /api/connections').length;
    // The query client reads its focus signal from the page becoming visible again.
    window.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(seen.filter((p) => p === 'GET /api/connections').length).toBeGreaterThan(before));
  });
});
