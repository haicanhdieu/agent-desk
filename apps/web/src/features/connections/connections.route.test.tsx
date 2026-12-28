import { ORG_HEADER } from '@agentdesk/contracts';
import { onlineManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { roleFixtures } from '@/mocks/dto/access';
import { agentsFixture } from '@/mocks/dto/agents';
import { connectionShowcase } from '@/mocks/dto/connections';
import { ids } from '@/mocks/dto/ids';
import { agentPluginDtos } from '@/mocks/dto/plugins';
import { providerFixtures, trelloManaged } from '@/mocks/dto/providers';
import { routeHandler } from '@/mocks/msw/http';
import { applyManagedWebhookScenario, type ManagedWebhookScenario } from '@/mocks/msw/connections';
import { mockDb } from '@/mocks/msw/db';
import { server } from '@/mocks/msw/node';
import { scenarios } from '@/mocks/msw/scenarios';
import { projectsQueries } from '@/features/projects/queries';
import { renderRoute, type RenderedRoute } from '@/test/renderRoute';
import { redirects } from './mutations';

const P = ids.project.storefront;
const PATH = `/o/acme/p/${P}/desk/connections`;
const FORBIDDEN = { level: 1, name: "You don't have access" } as const;

afterEach(() => vi.restoreAllMocks());

/** The catalog the picker read answers with. */
const catalog = [...providerFixtures, trelloManaged];

/** Paths the app requests while a test runs (API calls only). */
let seen: string[] = [];
const listener = ({ request }: { request: Request }) => {
  const url = new URL(request.url);
  if (url.pathname.startsWith('/api/')) seen.push(`${request.method} ${url.pathname}`);
};
afterEach(() => server.events.removeListener('request:start', listener));

const open = (
  role: 'owner' | 'orgAdmin' | 'member' | 'viewer',
  path = PATH,
  seed?: () => void,
  // The connector plugins that are on: every installed one unless a test narrows it, as before the pickers read the list.
  connectors: readonly string[] = [...providerFixtures, trelloManaged].map((p) => p.id),
  // The agent plugins that are on: every one unless a test narrows it.
  agentPlugins: readonly string[] = agentPluginDtos.map((a) => a.id),
) => {
  seen = [];
  server.events.on('request:start', listener);
  return renderRoute(path, {
    scenario: () => {
      scenarios.onboarding(role);
      seedAgents();
      seed?.();
      enabledConnectors(connectors, agentPlugins);
    },
  });
};

/** The project's agents: the fixture agents on this project (what the Agents page listed before). */
const seedAgents = (projectId: string = P) => {
  mockDb.state.agents = [
    ...mockDb.state.agents.filter((a) => a.projectId !== projectId),
    ...structuredClone(agentsFixture).map((a) => ({ ...a, projectId })),
  ];
};

/** Answers the project's picker read with these plugins on (what the platform and the organization allow). */
const enabledConnectors = (providerIds: readonly string[], agentIds: readonly string[] = []) => {
  server.use(
    routeHandler('projectPlugins.list', async () =>
      HttpResponse.json({
        agents: agentPluginDtos.filter((a) => agentIds.includes(a.id)),
        connectors: catalog.filter((p) => providerIds.includes(p.id)),
      }),
    ),
  );
};

/** The acme seat as a role that reads connections but cannot create them (a fixture role, not a built-in one). */
const asReader = () => {
  const seat = mockDb.state.memberships.find((m) => m.userId === ids.user.alice && m.orgId === ids.org.acme);
  if (!seat) throw new Error('no acme seat');
  seat.roleKey = 'project-creator';
};

const heading = () => screen.findByRole('heading', { level: 1, name: 'Connections' });
const addPane = () => screen.findByRole('complementary', { name: /Add connection|Add connector/ });
const reconnectPane = () => screen.findByRole('complementary', { name: /^Reconnect/ });
/** The plugin choices, opened from the Add connector button in the page title row. */
const openChoices = async (user: UserEvent) => {
  await user.click(await screen.findByRole('button', { name: 'Add connector' }));
  return screen.findByRole('complementary', { name: 'Add connector' });
};
/** Add connection, then the plugin's choice: its first step opens. */
const addPlugin = async (user: UserEvent, name: string) => {
  const choices = await openChoices(user);
  await user.click(within(choices).getByRole('radio', { name: new RegExp(name) }));
  return addPane();
};
const searchOf = (router: RenderedRoute['router']) => new URLSearchParams(router.state.location.searchStr);

const connectorsList = () => screen.findByRole('region', { name: 'Connectors list' });
const chip = (name: 'Agent' | 'Repository' | 'Board') => screen.getByRole('button', { name });
const agentsRead = () => seen.filter((s) => s === `GET /api/projects/${P}/agents`);
const connectionsRead = () => seen.filter((s) => s === `GET /api/projects/${P}/connections`);
const agentId = (name: string) => {
  const row = agentsFixture.find((a) => a.name === name);
  if (!row) throw new Error(`agent ${name} not in the fixtures`);
  return row.id;
};

describe('project Connections page: one list of connectors', () => {
  it('BR-1, BR-7: one list with no sections, agent rows before connection rows', async () => {
    await open('owner');
    const list = await connectorsList();
    const first = await within(list).findByText('Claude - Personal');
    const github = await within(list).findByRole('listitem', { name: 'GitHub connection' });
    expect(first.compareDocumentPosition(github) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(list).getAllByText('Agent').length).toBeGreaterThan(0);
    expect(screen.queryByRole('heading', { level: 2, name: /^Agents$/ })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Available plugins' })).toBeNull();
  });

  it('BR-2, BR-14: a reader without agent:read sees connections only, no Agent chip, no agent request, no denial', async () => {
    // A seat that reads connections and not agents (a fixture role, not a built-in one).
    await open('owner', `${PATH}?edit=${agentId('Claude - Personal')}`, () => asReader());
    const list = await connectorsList();
    await within(list).findByRole('listitem', { name: 'GitHub connection' });
    expect(screen.queryByText('Claude - Personal')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Agent' })).toBeNull();
    expect(chip('Repository')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('heading', FORBIDDEN)).toBeNull();
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(agentsRead()).toHaveLength(0);
  });

  it('BR-3: no ?kind= turns every kind on', async () => {
    await open('owner');
    await connectorsList();
    for (const name of ['Agent', 'Repository', 'Board'] as const) {
      expect(chip(name)).toHaveAttribute('aria-pressed', 'true');
    }
  });

  it('BR-4: turning Agent off hides its rows, stops the agents read and keeps ?kind= in the address', async () => {
    const { user, router } = await open('owner');
    await connectorsList();
    await screen.findByText('Claude - Personal');
    await user.click(chip('Agent'));
    await waitFor(() => expect(screen.queryByText('Claude - Personal')).toBeNull());
    expect(chip('Agent')).toHaveAttribute('aria-pressed', 'false');
    expect(searchOf(router).has('kind')).toBe(true);
    await user.click(chip('Agent'));
    await screen.findByText('Claude - Personal');
    expect(searchOf(router).has('kind')).toBe(false);
  });

  it('BR-4: with only Agent on the connections are not read; with Repository and Board off the list shows agents only', async () => {
    await open('owner', `${PATH}?kind=agent`);
    await screen.findByText('Claude - Personal');
    expect(connectionsRead()).toHaveLength(0);
    expect(screen.queryByRole('listitem', { name: 'GitHub connection' })).toBeNull();
  });

  it('BR-4: with Agent off the agents are not read', async () => {
    await open('owner', `${PATH}?kind=repo&kind=board`);
    await screen.findByRole('listitem', { name: 'GitHub connection' });
    expect(agentsRead()).toHaveLength(0);
    expect(screen.queryByText('Claude - Personal')).toBeNull();
  });

  it('BR-5: the last kind that is on stays on', async () => {
    const { user } = await open('owner', `${PATH}?kind=board`);
    await connectorsList();
    await user.click(chip('Board'));
    expect(chip('Board')).toHaveAttribute('aria-pressed', 'true');
  });

  it('BR-6: an invalid ?kind= turns every kind on; Back restores the earlier filter', async () => {
    const { user, router } = await open('owner', `${PATH}?kind=bogus`);
    await connectorsList();
    expect(chip('Agent')).toHaveAttribute('aria-pressed', 'true');
    expect(chip('Board')).toHaveAttribute('aria-pressed', 'true');
    await user.click(chip('Agent'));
    await waitFor(() => expect(chip('Agent')).toHaveAttribute('aria-pressed', 'false'));
    act(() => router.history.back());
    await waitFor(() => expect(chip('Agent')).toHaveAttribute('aria-pressed', 'true'));
  });

  it('BR-8: one Add connector button in the title row; a viewer has none', async () => {
    await open('owner');
    await connectorsList();
    expect(screen.getAllByRole('button', { name: 'Add connector' })).toHaveLength(1);
  });

  it('BR-8: a viewer sees no Add connector button', async () => {
    await open('owner', PATH, () => asReader());
    await connectorsList();
    await screen.findByRole('listitem', { name: 'GitHub connection' });
    expect(screen.queryByRole('button', { name: 'Add connector' })).toBeNull();
  });

  it('BR-9: the choices list the enabled agent and connector plugins; a plugin that is off is left out', async () => {
    const { user } = await open('owner', PATH, undefined, ['github'], ['claude']);
    await connectorsList();
    const choices = await openChoices(user);
    expect(within(choices).getByRole('radio', { name: /Claude/ })).toBeInTheDocument();
    expect(within(choices).getByRole('radio', { name: /GitHub/ })).toBeInTheDocument();
    expect(within(choices).queryByRole('radio', { name: /Codex/ })).toBeNull();
    expect(within(choices).queryByRole('radio', { name: /Jira/ })).toBeNull();
  });

  it('BR-17: with no plugin enabled the pane says none is available', async () => {
    const { user } = await open('owner', PATH, undefined, [], []);
    await connectorsList();
    const choices = await openChoices(user);
    expect(within(choices).getByText('No plugins are available to connect.')).toBeInTheDocument();
  });

  it('BR-17: an agent whose plugin is off reads Unavailable', async () => {
    await open('owner', PATH, undefined, undefined, ['codex']);
    const row = (await screen.findByText('Claude - Personal')).closest('li');
    expect(row).toHaveTextContent('Unavailable');
  });

  it('BR-11: an agent plugin opens the agent form with Back to the choices and no provider picker', async () => {
    const { user, router } = await open('owner');
    const choices = await openChoices(user);
    await user.click(within(choices).getByRole('radio', { name: /Claude/ }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Add agent' })).toBeInTheDocument();
    expect(searchOf(router).get('add')).toBe('claude');
    expect(screen.queryByRole('radio', { name: 'Codex' })).toBeNull();
    await user.click(screen.getByRole('button', { name: /Back to the choices/ }));
    expect(await screen.findByRole('radio', { name: /Claude/ })).toBeInTheDocument();
    expect(searchOf(router).get('add')).toBe('new');
  });

  it('BR-11: a connector plugin opens the connect pane', async () => {
    const { user } = await open('owner');
    await addPlugin(user, 'GitHub');
    expect(await screen.findByRole('button', { name: 'Back to the choices' })).toBeInTheDocument();
  });

  it('BR-12: saving an agent closes the pane, says so and lists the new agent', async () => {
    const { user, router } = await open('owner', `${PATH}?add=claude`);
    await screen.findByRole('heading', { level: 2, name: 'Add agent' });
    await user.type(screen.getByLabelText('Name'), 'Claude - Fresh');
    await user.type(screen.getByLabelText('Account label'), 'Fresh');
    await user.type(screen.getByLabelText('Subscription token'), 'sk-ant-oat01-replace-me-0123456789');
    await user.click(screen.getByRole('button', { name: 'Save agent' }));
    expect(await screen.findByText('Agent saved')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('heading', { level: 2, name: 'Add agent' })).toBeNull());
    expect(await screen.findByText('Claude - Fresh')).toBeInTheDocument();
    expect(searchOf(router).has('add')).toBe(false);
  });

  it('BR-12: the secret of a saved agent is in no query or mutation cache entry, nor in the page after the pane closes', async () => {
    const secret = 'sk-ant-oat01-cache-check-0123456789';
    const { user, queryClient } = await open('owner', `${PATH}?add=claude`);
    await screen.findByRole('heading', { level: 2, name: 'Add agent' });
    await user.type(screen.getByLabelText('Name'), 'Claude - Cache');
    await user.type(screen.getByLabelText('Account label'), 'Cache');
    await user.type(screen.getByLabelText('Subscription token'), secret);
    await user.click(screen.getByRole('button', { name: 'Save agent' }));
    expect(await screen.findByText('Agent saved')).toBeInTheDocument();
    const queries = JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
    );
    const mutations = JSON.stringify(
      queryClient
        .getMutationCache()
        .getAll()
        .map((m) => [m.state, m.options.mutationKey]),
    );
    expect(queries).not.toContain(secret);
    expect(mutations).not.toContain(secret);
    await waitFor(() => expect(screen.queryByRole('heading', { level: 2, name: 'Add agent' })).toBeNull());
    expect(document.body.innerHTML).not.toContain(secret);
  });

  it('TC-62.5: Escape closes the agent pane and removes add from the address', async () => {
    const { user, router } = await open('owner', `${PATH}?add=claude`);
    await screen.findByRole('heading', { level: 2, name: 'Add agent' });
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('heading', { level: 2, name: 'Add agent' })).toBeNull());
    expect(searchOf(router).has('add')).toBe(false);
  });

  it('BR-13: Edit on an agent opens its form; Reconnect on a connection then replaces it (one pane at a time)', async () => {
    const { user, router } = await open('owner');
    await user.click(await screen.findByRole('button', { name: 'Edit Claude - Personal' }));
    expect(searchOf(router).get('edit')).toBe(agentId('Claude - Personal'));
    expect(await screen.findByRole('heading', { level: 2, name: 'Edit agent' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Actions for GitHub connection' }));
    await user.click(await screen.findByRole('button', { name: 'Reconnect' }));
    await reconnectPane();
    expect(screen.queryByRole('heading', { level: 2, name: 'Edit agent' })).toBeNull();
    expect(searchOf(router).has('edit')).toBe(false);
    expect(searchOf(router).get('reconnect')).not.toBeNull();
  });

  it('BR-13: an agent reader without agent:update gets View and no write actions', async () => {
    await open('orgAdmin', PATH, () => asReader());
    await connectorsList();
    expect(screen.queryByRole('button', { name: 'Edit Claude - Personal' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add connector' })).toBeNull();
  });

  it('an old ?edit= of an agent that does not exist shows the list and no pane (BR-14)', async () => {
    await open('owner', `${PATH}?edit=00000000-0000-4000-8000-000000000000`);
    await connectorsList();
    await screen.findByText('Claude - Personal');
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  it('BR-15: the agents read failing keeps the connections and offers Retry; Retry brings the agents back', async () => {
    const { user } = await open('owner', PATH, () =>
      scenarios.problem('agents.list', { status: 500, title: 'Boom', type: 'internal' }),
    );
    await screen.findByRole('listitem', { name: 'GitHub connection' });
    expect(await screen.findByText(/Agents could not be loaded/)).toBeInTheDocument();
    server.resetHandlers();
    enabledConnectors(
      [],
      agentPluginDtos.map((a) => a.id),
    );
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Claude - Personal')).toBeInTheDocument();
    expect(screen.queryByText(/Agents could not be loaded/)).toBeNull();
  });

  it('BR-15: the connections read failing keeps the agents and says so', async () => {
    await open('owner', PATH, () =>
      scenarios.problem('projectConnections.list', { status: 500, title: 'Boom', type: 'internal' }),
    );
    await screen.findByText('Claude - Personal');
    expect(await screen.findByText(/Repositories and boards could not be loaded/)).toBeInTheDocument();
  });

  it('BR-15: both reads failing shows the page error, not an empty list', async () => {
    await open('owner', PATH, () => {
      scenarios.problem('agents.list', { status: 500, title: 'Boom', type: 'internal' });
      scenarios.problem('projectConnections.list', { status: 500, title: 'Boom', type: 'internal' });
    });
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByText('No connectors yet')).toBeNull();
  });

  it('BR-16: with no agents and no connections one empty state shows, with Add connector for an admin', async () => {
    await open('owner', PATH, () => {
      mockDb.state.agents = mockDb.state.agents.filter((a) => a.projectId !== P);
      scenarios.projectConnections('no-plugin', P);
    });
    expect(await screen.findByText('No connectors yet')).toBeInTheDocument();
  });
});

describe('project Connections page: effective plugins', () => {
  it('BR-18: a connection whose plugin is off reads Unavailable and says its settings are kept', async () => {
    await open('owner', PATH, undefined, ['jira']);
    await heading();
    const row = await screen.findByRole('listitem', { name: 'GitHub connection' });
    expect(row).toHaveTextContent('Unavailable');
    expect(row).toHaveTextContent('GitHub is turned off. Existing settings are kept.');
  });

  it('BR-19: Add connection lists the enabled plugins only', async () => {
    const { user } = await open('owner', PATH, undefined, ['github', 'jira']);
    await heading();
    const choices = await openChoices(user);
    expect(within(choices).getByRole('radio', { name: /GitHub/ })).toBeInTheDocument();
    expect(within(choices).getByRole('radio', { name: /Jira/ })).toBeInTheDocument();
    expect(within(choices).queryByRole('radio', { name: /GitLab/ })).toBeNull();
    expect(within(choices).queryByRole('radio', { name: /Trello/ })).toBeNull();
  });
});

describe('project Connections page: personal access tokens', () => {
  const savedPersonalToken = () => {
    mockDb.state.connections.push({
      ...connectionShowcase.githubWorking,
      id: 'c0000000-0000-4000-8000-0000000000a3',
      health: 'needs_reconnect',
      method: { id: 'pat', label: 'Personal access token' },
      accountName: 'token-account',
      orgId: ids.org.acme,
      projectId: P,
    });
  };

  it('a saved personal token connection has no runs warning and Reconnect opens on its fields', async () => {
    const { user } = await open('owner', PATH, savedPersonalToken);
    await heading();
    const rows = await screen.findAllByRole('listitem', { name: 'GitHub connection' });
    const row = rows.find((r) => r.textContent?.includes('token-account'));
    if (!row) throw new Error('no seeded row');
    expect(within(row).queryByText("Runs can't use this")).not.toBeInTheDocument();
    await user.click(within(row).getByRole('button', { name: 'Reconnect' }));
    const dialog = await reconnectPane();
    expect(within(dialog).queryByRole('radiogroup')).not.toBeInTheDocument();
    expect(within(dialog).getByLabelText('Personal access token')).toBeInTheDocument();
  });
});

describe('project Connections page', () => {
  it('BR-49 lists connections with Used for and plugins with type chips', async () => {
    await open('owner');
    await heading();
    const connected = screen.getByRole('region', { name: 'Connectors list' });
    const row = within(connected).getByRole('listitem', { name: 'GitHub connection' });
    expect(row).toHaveTextContent('acme-co');
    expect(row).toHaveTextContent('Used for');
    expect(row).toHaveTextContent('Repository');
    expect(screen.getByRole('button', { name: 'Add connector' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Available plugins' })).not.toBeInTheDocument();
    expect(seen).toContain(`GET /api/projects/${P}/connections`);
    expect(seen).not.toContain('GET /api/connections');
  });

  it('hides Connect, Reconnect and Disconnect without connection:create', async () => {
    await open('owner', PATH, asReader);
    await heading();
    expect(screen.getByRole('listitem', { name: 'GitHub connection' })).toHaveTextContent('acme-co');
    expect(screen.queryByRole('button', { name: 'Add connection' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reconnect' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Actions for GitHub connection' })).not.toBeInTheDocument();
  });

  it('BR-54 shows the no-access page without connection:read and reads nothing', async () => {
    await open('member');
    expect(await screen.findByRole('heading', FORBIDDEN)).toBeInTheDocument();
    expect(seen.filter((p) => /\/connections/.test(p))).toEqual([]);
  });

  it("BR-54 MSW 403 renders You don't have access", async () => {
    server.use(
      http.get('*/api/projects/:projectId/connections', () =>
        HttpResponse.json({ title: 'Forbidden', status: 403 }, { status: 403 }),
      ),
    );
    await open('owner');
    expect(await screen.findByRole('heading', FORBIDDEN)).toBeInTheDocument();
  });

  it("another project's 404 renders not found", async () => {
    // The API answers 404 for a project the person cannot reach, with no hint that it exists.
    server.use(
      http.get('*/api/projects/:projectId/connections', () =>
        HttpResponse.json({ title: 'Not Found', status: 404 }, { status: 404 }),
      ),
    );
    await open('owner');
    expect(await screen.findByRole('heading', { level: 1, name: 'Page not found' })).toBeInTheDocument();
    expect(screen.queryByRole('listitem', { name: 'GitHub connection' })).not.toBeInTheDocument();
  });

  it('a connection manager without connection-user-mapping:read gets Reconnect but no Provider users action', async () => {
    const role = {
      id: 'b1000000-0000-4000-8000-0000000000f1',
      key: 'connection-manager',
      name: 'Connection manager',
      builtIn: true,
      assignableScopes: ['org' as const],
      permissions: [
        { permission: 'project:read' as const, condition: 'any' as const },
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
      http.get('*/api/projects/:projectId/connections', () =>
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
      http.post('*/api/projects/:projectId/connections', () =>
        HttpResponse.json(
          { title: 'Internal server error', status: 500, requestId: 'req_01JD7Q3M8V2K' },
          { status: 500 },
        ),
      ),
    );
    const { user } = await open('owner');
    await heading();
    const dialog = await addPlugin(user, 'Jira');
    await user.type(within(dialog).getByLabelText('Jira site'), 'https://harbor-labs.atlassian.net');
    await user.type(within(dialog).getByLabelText('Account email'), 'kim.hale@harborlabs.dev');
    await user.type(within(dialog).getByLabelText('API token'), 's3cret');
    await user.click(within(dialog).getByRole('button', { name: 'Connect' }));

    expect(await within(dialog).findByText('Could not connect to Jira')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Jira site')).toHaveValue('https://harbor-labs.atlassian.net');
    expect(within(dialog).getByLabelText('Account email')).toHaveValue('kim.hale@harborlabs.dev');
    expect(within(dialog).getByLabelText('API token')).toHaveValue('');
    expect(screen.queryByRole('listitem', { name: 'Jira connection' })).not.toBeInTheDocument();
  });

  it.each([
    [503, 'provider-unavailable', 'Jira did not answer. Try again in a moment.'],
    [409, 'provider-reauthorization-required', 'Jira would not let this account in'],
  ])('a %s answer of type %s shows the banner "%s"', async (status, type, text) => {
    server.use(
      http.post('*/api/projects/:projectId/connections', () =>
        HttpResponse.json({ title: 'Provider problem', status, type }, { status }),
      ),
    );
    const { user } = await open('owner');
    await heading();
    const dialog = await addPlugin(user, 'Jira');
    await user.type(within(dialog).getByLabelText('Jira site'), 'https://harbor-labs.atlassian.net');
    await user.type(within(dialog).getByLabelText('Account email'), 'kim.hale@harborlabs.dev');
    await user.type(within(dialog).getByLabelText('API token'), 's3cret');
    await user.click(within(dialog).getByRole('button', { name: 'Connect' }));
    expect(await within(dialog).findByText(text)).toBeInTheDocument();
    expect(screen.queryByRole('listitem', { name: 'Jira connection' })).not.toBeInTheDocument();
  });

  it('shows the declared field errors and sends nothing while a field is wrong', async () => {
    const { user } = await open('owner');
    await heading();
    const dialog = await addPlugin(user, 'Jira');
    await user.type(within(dialog).getByLabelText('Jira site'), 'your-team');
    await user.click(within(dialog).getByRole('button', { name: 'Connect' }));
    expect(
      await within(dialog).findByText('Enter a full URL, like https://your-team.atlassian.net.'),
    ).toBeInTheDocument();
    expect(within(dialog).getByText('Enter the account email.')).toBeInTheDocument();
    expect(within(dialog).getByText('Enter the API token.')).toBeInTheDocument();
    expect(seen).not.toContain(`POST /api/projects/${P}/connections`);
  });

  it('shows the server field errors under their fields', async () => {
    server.use(
      http.post('*/api/projects/:projectId/connections', () =>
        HttpResponse.json(
          {
            title: 'Validation failed',
            status: 422,
            type: 'urn:agentdesk:problem:validation',
            errors: [{ pointer: '/fields/site', detail: 'Could not reach that site.' }],
          },
          { status: 422 },
        ),
      ),
    );
    const { user } = await open('owner');
    await heading();
    const dialog = await addPlugin(user, 'Jira');
    await user.type(within(dialog).getByLabelText('Jira site'), 'https://nowhere.example.com');
    await user.type(within(dialog).getByLabelText('Account email'), 'kim.hale@harborlabs.dev');
    await user.type(within(dialog).getByLabelText('API token'), 's3cret');
    await user.click(within(dialog).getByRole('button', { name: 'Connect' }));
    expect(
      await within(dialog).findByText(
        'Enter your Atlassian Cloud address, like https://your-team.atlassian.net, with no path or port.',
      ),
    ).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Jira site')).toHaveValue('https://nowhere.example.com');
  });

  it('BR-16 a form connect shows the working row', async () => {
    const { user } = await open('owner');
    await heading();
    const dialog = await addPlugin(user, 'Jira');
    await user.type(within(dialog).getByLabelText('Jira site'), 'https://harbor-labs.atlassian.net');
    await user.type(within(dialog).getByLabelText('Account email'), 'kim.hale@harborlabs.dev');
    await user.type(within(dialog).getByLabelText('API token'), 's3cret');
    await user.click(within(dialog).getByRole('button', { name: 'Connect' }));
    expect(await screen.findByRole('listitem', { name: 'Jira connection' })).toHaveTextContent(
      'harbor-labs.atlassian.net',
    );
    await waitFor(() => expect(screen.queryByRole('complementary')).not.toBeInTheDocument());
    expect(await screen.findByText('Connected Jira.')).toBeInTheDocument();
    // The list is read again after the write; the row is never added by hand.
    expect(seen.filter((p) => p === `GET /api/projects/${P}/connections`).length).toBeGreaterThanOrEqual(2);
    expect(seen).toContain(`POST /api/projects/${P}/connections`);
  });

  it('a redirect method asks the project route and goes to the URL the API returns', async () => {
    const to = vi.spyOn(redirects, 'to').mockImplementation(() => undefined);
    server.use(
      http.post('*/api/projects/:projectId/connection-requests', () =>
        HttpResponse.json({ url: 'https://github.invalid/install' }, { status: 201 }),
      ),
    );
    const { user } = await open('owner');
    await heading();
    const dialog = await addPlugin(user, 'GitHub');
    // The plugin's App method declares setup fields: they are asked for before the person leaves.
    await user.click(within(dialog).getByRole('button', { name: 'Continue' }));
    await user.type(within(dialog).getByLabelText('App ID'), '1234567');
    await user.type(within(dialog).getByLabelText('App slug'), 'harbor-labs-desk');
    await user.upload(
      within(dialog).getByLabelText(/Private key/),
      new File(['-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n'], 'app.pem'),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Continue to GitHub' }));
    await waitFor(() => expect(to).toHaveBeenCalledWith('https://github.invalid/install'));
    expect(seen).toContain(`POST /api/projects/${P}/connection-requests`);
  });

  describe('a start that names a request waits here for the provider', () => {
    const REQUEST = '5f0c8a3e-2b1d-4c77-9a65-0d4e8f7b6c21';
    const PAGE = 'https://github.invalid/install';
    const connectedAnswer = { status: 'connected', connectionId: '0b9d6c1a-7e42-4f58-8c3b-6a1f2e5d4c70' };
    const foundOn = (...names: string[]) => ({
      status: 'found',
      accounts: names.map((name, i) => ({ id: String(i + 1), name })),
      accountId: names.length === 1 ? '1' : null,
    });

    /**
     * Answers the start, the reads and the completions in order (the last one repeats; a number is an error status).
     */
    function script(reads: (object | number)[], ...completions: (object | number)[]) {
      const bodies: unknown[] = [];
      let read = 0;
      let sent = 0;
      const answer = (body: object | number, status: number) =>
        typeof body === 'number'
          ? HttpResponse.json(
              { type: 'about:blank', title: 'error', status: body },
              { status: body, headers: { 'content-type': 'application/problem+json' } },
            )
          : HttpResponse.json(body, { status });
      server.use(
        http.post('*/api/projects/:projectId/connection-requests', () =>
          HttpResponse.json({ url: PAGE, requestId: REQUEST }, { status: 201 }),
        ),
        http.get(`*/api/projects/:projectId/connection-requests/${REQUEST}`, () => {
          const next = reads[Math.min(read, reads.length - 1)] ?? 404;
          read += 1;
          return answer(next, 200);
        }),
        http.post(`*/api/projects/:projectId/connection-requests/${REQUEST}/completion`, async ({ request }) => {
          bodies.push(await request.json());
          const next = completions[Math.min(sent, completions.length - 1)] ?? connectedAnswer;
          sent += 1;
          return answer(next, 201);
        }),
      );
      return { bodies };
    }

    async function startApp() {
      const { user } = await open('owner');
      await heading();
      const pane = await addPlugin(user, 'GitHub');
      await user.click(within(pane).getByRole('button', { name: 'Continue' }));
      await user.type(within(pane).getByLabelText('App ID'), '1234567');
      await user.type(within(pane).getByLabelText('App slug'), 'harbor-labs-desk');
      await user.upload(
        within(pane).getByLabelText(/Private key/),
        new File(['-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n'], 'app.pem'),
      );
      await user.click(within(pane).getByRole('button', { name: 'Continue to GitHub' }));
      return { user };
    }
    /** The person comes back to this tab: the page reads at once instead of on its next turn. */
    const comeBack = () => act(() => void window.dispatchEvent(new Event('visibilitychange')));

    it('opens the provider once in a new tab, stays here, and completes the one account it finds', async () => {
      const to = vi.spyOn(redirects, 'to').mockImplementation(() => undefined);
      const opened = vi.spyOn(redirects, 'open').mockReturnValue(true);
      const waiting = { status: 'waiting', approval: false };
      const { bodies } = script([waiting, waiting, foundOn('harbor-labs')]);
      await startApp();
      expect(await screen.findByRole('heading', { name: 'Waiting for GitHub' })).toBeInTheDocument();
      expect(await screen.findByRole('link', { name: 'Open GitHub again' })).toHaveAttribute('href', PAGE);
      comeBack();
      await waitFor(() => expect(seen.filter((s) => s.endsWith(REQUEST)).length).toBeGreaterThanOrEqual(2));
      comeBack();
      expect(await screen.findByText('Connected GitHub.')).toBeInTheDocument();
      expect(bodies).toEqual([{ accountId: '1' }]);
      expect(opened).toHaveBeenCalledExactlyOnceWith(PAGE);
      expect(to).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.queryByRole('complementary')).not.toBeInTheDocument());
    });

    it('says to open the provider when the browser blocks the tab, and Back returns to the filled form', async () => {
      vi.spyOn(redirects, 'open').mockReturnValue(false);
      script([{ status: 'waiting', approval: true }]);
      const { user } = await startApp();
      expect(await screen.findByRole('heading', { name: 'Waiting for an approval' })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Open GitHub' })).toHaveAttribute('href', PAGE);
      await user.click(screen.getByRole('button', { name: 'Back to the details' }));
      expect(screen.getByLabelText('App ID')).toHaveValue('1234567');
      expect(screen.getByRole('button', { name: 'Continue to GitHub' })).toBeEnabled();
    });

    it('completes the account the person picks, then opens the confirmation the provider asks for', async () => {
      const opened = vi.spyOn(redirects, 'open').mockReturnValue(true);
      const confirm = { status: 'confirm', url: 'https://github.invalid/authorize' };
      const { bodies } = script([foundOn('harbor-labs', 'kim-hale'), connectedAnswer], confirm);
      const { user } = await startApp();
      await user.click(await screen.findByRole('radio', { name: 'kim-hale' }));
      await user.click(screen.getByRole('button', { name: 'Connect' }));
      expect(await screen.findByRole('heading', { name: 'Confirm on GitHub' })).toBeInTheDocument();
      expect(bodies).toEqual([{ accountId: '2' }]);
      expect(opened).toHaveBeenCalledExactlyOnceWith('https://github.invalid/authorize');
      comeBack();
      expect(await screen.findByText('Connected GitHub.')).toBeInTheDocument();
    });

    it('a completion that gets no answer is sent again, and the form is not dropped', async () => {
      vi.spyOn(redirects, 'open').mockReturnValue(true);
      const { bodies } = script([foundOn('harbor-labs')], 503, connectedAnswer);
      await startApp();
      expect(await screen.findByText('GitHub is not answering. Agent Desk keeps trying.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Back to the details' })).toBeEnabled();
      expect(await screen.findByText('Connected GitHub.', {}, { timeout: 8000 })).toBeInTheDocument();
      expect(bodies).toEqual([{ accountId: '1' }, { accountId: '1' }]);
    }, 15_000);

    it('Back during an offline retry sends no completion once the network returns', async () => {
      vi.spyOn(redirects, 'open').mockReturnValue(true);
      script([foundOn('harbor-labs')]);
      let answered = 0;
      let accepted = 0;
      server.use(
        http.post(`*/api/projects/:projectId/connection-requests/${REQUEST}/completion`, () => {
          if (!onlineManager.isOnline()) return HttpResponse.error();
          if (answered++ === 0) return HttpResponse.json({ type: 'about:blank', status: 503 }, { status: 503 });
          accepted += 1;
          return HttpResponse.json(connectedAnswer, { status: 201 });
        }),
      );
      // In place before the retry timer is set. Time still passes by itself, for userEvent and `findBy*`.
      vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
      const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
      try {
        const { user } = await startApp();
        expect(await screen.findByText('GitHub is not answering. Agent Desk keeps trying.')).toBeInTheDocument();
        try {
          act(() => onlineManager.setOnline(false));
          // Longer than the time until the completion is sent again.
          await wait(3500);
          await user.click(screen.getByRole('button', { name: 'Back to the details' }));
        } finally {
          act(() => onlineManager.setOnline(true));
        }
        await wait(500);
        expect(accepted).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }, 15_000);

    it('reads the connections list again when a completion fails', async () => {
      vi.spyOn(redirects, 'open').mockReturnValue(true);
      script([foundOn('harbor-labs')], 409);
      const list = `GET /api/projects/${P}/connections`;
      await startApp();
      expect(await screen.findByText('Could not connect to GitHub')).toBeInTheDocument();
      // The first read of the page, and the one after the failure.
      await waitFor(() => expect(seen.filter((s) => s === list).length).toBeGreaterThanOrEqual(2));
    });

    it('a reconnect waits here too and completes on the connection it reconnects', async () => {
      vi.spyOn(redirects, 'open').mockReturnValue(true);
      script([foundOn('harbor-labs')]);
      let sent: unknown;
      server.use(
        http.post('*/api/projects/:projectId/connection-requests', async ({ request }) => {
          sent = await request.json();
          return HttpResponse.json({ url: PAGE, requestId: REQUEST }, { status: 201 });
        }),
      );
      const { user } = await open('owner', PATH, () =>
        mockDb.state.connections.push({
          ...connectionShowcase.githubWorking,
          health: 'needs_reconnect',
          orgId: ids.org.acme,
          projectId: P,
        }),
      );
      await heading();
      // Only the connection that needs it offers Reconnect on its row.
      await user.click(await screen.findByRole('button', { name: 'Reconnect' }));
      const pane = await reconnectPane();
      await user.type(within(pane).getByLabelText('App ID'), '1234567');
      await user.type(within(pane).getByLabelText('App slug'), 'harbor-labs-desk');
      await user.upload(
        within(pane).getByLabelText(/Private key/),
        new File(['-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n'], 'app.pem'),
      );
      await user.click(within(pane).getByRole('button', { name: 'Continue to GitHub' }));
      expect(await screen.findByText('Connected GitHub.')).toBeInTheDocument();
      expect(sent).toMatchObject({ connectionId: connectionShowcase.githubWorking.id });
    });

    it.each([
      ['a completion the API refuses', [foundOn('harbor-labs')], 409],
      ['a request that is gone', [404], 409],
      ['a provider that does not answer the first read', [503], 409],
    ] as const)('%s returns to the form with what went wrong', async (_name, reads, completion) => {
      vi.spyOn(redirects, 'open').mockReturnValue(true);
      script([...reads], completion);
      await startApp();
      expect(await screen.findByText('Could not connect to GitHub')).toBeInTheDocument();
      expect(screen.getByLabelText('App ID')).toHaveValue('1234567');
      expect(screen.queryByText('Connected GitHub.')).not.toBeInTheDocument();
    });

    it('a new tab gets no way back to this page, and a blocked one is reported', () => {
      const tab = { opener: window };
      const spy = vi
        .spyOn(window, 'open')
        .mockReturnValueOnce(tab as unknown as Window)
        .mockReturnValueOnce(null);
      expect(redirects.open(PAGE)).toBe(true);
      expect(tab.opener).toBeNull();
      expect(redirects.open(PAGE)).toBe(false);
      spy.mockRestore();
    });
  });

  it('?connectPending= says an owner has to approve, and is no failure', async () => {
    await open('owner', `${PATH}?connectPending=github`);
    expect(await screen.findByText('GitHub waits for an approval')).toBeInTheDocument();
    expect(screen.queryByText('GitHub was not connected')).not.toBeInTheDocument();
  });

  it('Reconnect on a form connection opens its fields and replaces the credential', async () => {
    const seed = () =>
      mockDb.state.connections.push({
        ...connectionShowcase.jiraNeedsReconnect,
        orgId: ids.org.acme,
        projectId: P,
      });
    const { user } = await open('owner', PATH, seed);
    await heading();
    const row = await screen.findByRole('listitem', { name: 'Jira connection' });
    await user.click(within(row).getByRole('button', { name: 'Reconnect' }));
    const dialog = await reconnectPane();
    await user.type(within(dialog).getByLabelText('Jira site'), 'https://harbor-labs.atlassian.net');
    await user.type(within(dialog).getByLabelText('Account email'), 'kim.hale@harborlabs.dev');
    await user.type(within(dialog).getByLabelText('API token'), 'fresh');
    await user.click(within(dialog).getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(screen.queryByRole('complementary')).not.toBeInTheDocument());
    await waitFor(() =>
      expect(
        within(screen.getByRole('listitem', { name: 'Jira connection' })).queryByRole('button', { name: 'Reconnect' }),
      ).not.toBeInTheDocument(),
    );
    expect(seen.some((p) => p.startsWith('PUT') && p.endsWith('/credential'))).toBe(true);
  });

  it('Reconnect on a connection with no saved method opens on the App fields, not the method choice', async () => {
    const seed = () =>
      mockDb.state.connections.push({
        ...connectionShowcase.githubWorking,
        health: 'needs_reconnect',
        method: null,
        orgId: ids.org.acme,
        projectId: P,
      });
    const { user } = await open('owner', PATH, seed);
    await heading();
    const connected = screen.getByRole('region', { name: 'Connectors list' });
    const rows = await within(connected).findAllByRole('listitem', { name: 'GitHub connection' });
    const row = rows.find((r) => r.textContent?.includes('harbor-labs'));
    if (!row) throw new Error('no seeded reconnect row');
    await user.click(within(row).getByRole('button', { name: 'Reconnect' }));
    const dialog = await reconnectPane();
    expect(within(dialog).getByLabelText('App ID')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument();
  });

  it('BR-8 Disconnect confirm then the row is gone', async () => {
    const { user } = await open('owner');
    await heading();
    await user.click(screen.getByRole('button', { name: 'Actions for GitHub connection' }));
    await user.click(await screen.findByRole('button', { name: 'Disconnect' }));
    const dialog = await screen.findByRole('dialog', { name: 'Disconnect GitHub?' });
    expect(
      within(dialog).getByText("It serves this project's repository and board. Both will be cleared."),
    ).toBeInTheDocument();
    expect(within(dialog).getByText(/Agent Desk cannot remove old webhooks at the provider/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(screen.queryByRole('listitem', { name: 'GitHub connection' })).not.toBeInTheDocument());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(seen.some((p) => p.startsWith('DELETE') && p.includes(`/api/projects/${P}/connections/`))).toBe(true);
  });

  it('BR-32 Disconnect waits for the webhook check: a slow read keeps it off, then the note shows');

  it('BR-32 a failed webhook check shows an error and never confirms');

  it('BR-32 reopening Disconnect after a failed webhook check reads it again and confirms', async () => {
    const { user, queryClient } = await open('owner');
    await heading();
    // The webhook read fails with no data to show (reset, then refused again).
    server.use(
      http.get('*/api/projects/:projectId/connection', () =>
        HttpResponse.json({ type: 'about:blank', title: 'Boom', status: 500 }, { status: 500 }),
      ),
    );
    await queryClient.resetQueries({ queryKey: projectsQueries.connection('acme', P).queryKey });
    const openDialog = async () => {
      await user.click(screen.getByRole('button', { name: 'Actions for GitHub connection' }));
      await user.click(await screen.findByRole('button', { name: 'Disconnect' }));
      return screen.findByRole('dialog', { name: 'Disconnect GitHub?' });
    };
    const failed = await openDialog();
    expect(await within(failed).findByText(/Close this and try again/)).toBeInTheDocument();
    expect(within(failed).getByRole('button', { name: 'Disconnect' })).toBeDisabled();
    await user.click(within(failed).getByRole('button', { name: 'Cancel' }));
    server.resetHandlers();
    const again = await openDialog();
    await waitFor(() => expect(within(again).getByRole('button', { name: 'Disconnect' })).toBeEnabled());
    expect(within(again).queryByText(/Close this and try again/)).not.toBeInTheDocument();
  });

  it('Disconnect refused while runs are in progress keeps the dialog open with the refusal', async () => {
    server.use(
      http.delete('*/api/projects/:projectId/connections/:connectionId', () =>
        HttpResponse.json(
          {
            type: 'runs-in-progress',
            title: 'Runs in progress',
            status: 409,
            detail: '2 runs are still in progress. Wait for them to finish or stop them, then try again.',
            runsInProgress: 2,
          },
          { status: 409 },
        ),
      ),
    );
    const { user } = await open('owner');
    await heading();
    await user.click(screen.getByRole('button', { name: 'Actions for GitHub connection' }));
    await user.click(await screen.findByRole('button', { name: 'Disconnect' }));
    const dialog = await screen.findByRole('dialog', { name: 'Disconnect GitHub?' });
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect' }));
    expect(
      await within(dialog).findByText(
        '2 runs are still in progress. Wait for them to finish or stop them, then try again.',
      ),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Disconnect' })).toBeEnabled();
    expect(screen.getByRole('listitem', { name: 'GitHub connection' })).toBeInTheDocument();
  });

  it('returning from the provider focuses the heading and announces it in a live banner', async () => {
    await open('owner', `${PATH}?connected=github`);
    const h1 = await heading();
    expect(await screen.findByRole('status')).toHaveTextContent('Connected GitHub.');
    await waitFor(() => expect(h1).toHaveFocus());
  });

  it('a refused or cancelled return says the plugin was not connected, with the request id and the way back', async () => {
    await open('owner', `${PATH}?connectError=github&requestId=req_8f2c1a`);
    await heading();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('GitHub was not connected');
    expect(alert).toHaveTextContent('The install was cancelled or GitHub refused it. Nothing was changed.');
    expect(alert).toHaveTextContent('Request ID: req_8f2c1a');
    expect(within(alert).getByRole('link', { name: 'Back to Connections' })).toHaveAttribute('href', PATH);
  });

  it('reads the lists again when the window gains focus', async () => {
    await open('owner');
    await heading();
    const list = `GET /api/projects/${P}/connections`;
    const before = seen.filter((p) => p === list).length;
    // The query client reads its focus signal from the page becoming visible again.
    window.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(seen.filter((p) => p === list).length).toBeGreaterThan(before));
  });
});

const seedNeedsReconnect = () =>
  mockDb.state.connections.push({
    ...connectionShowcase.jiraNeedsReconnect,
    orgId: ids.org.acme,
    projectId: P,
  });

describe('the pane follows ?add= and ?reconnect=', () => {
  it('?add=new opens the plugin choices', async () => {
    await open('owner', `${PATH}?add=new`);
    await heading();
    const pane = await addPane();
    expect(within(pane).getByRole('radio', { name: /Jira/ })).toBeInTheDocument();
    expect(within(pane).getByRole('radio', { name: /GitHub/ })).toBeInTheDocument();
  });

  it("?add=<known id> opens that plugin's step with empty fields", async () => {
    await open('owner', `${PATH}?add=jira`);
    await heading();
    const pane = await addPane();
    expect(within(pane).getByLabelText('Jira site')).toHaveValue('');
    expect(within(pane).queryByRole('radio', { name: /GitHub/ })).not.toBeInTheDocument();
  });

  it('?add=<unknown id> shows the plain list and makes no connect request', async () => {
    await open('owner', `${PATH}?add=no-such-plugin`);
    await screen.findByRole('listitem', { name: 'GitHub connection' });
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    expect(seen.filter((p) => p.startsWith('POST'))).toEqual([]);
  });

  it("?reconnect=<id> opens Reconnect on the saved method's fields", async () => {
    await open('owner', `${PATH}?reconnect=${connectionShowcase.jiraNeedsReconnect.id}`, seedNeedsReconnect);
    await heading();
    const pane = await reconnectPane();
    expect(within(pane).getByLabelText('Jira site')).toBeInTheDocument();
    expect(within(pane).queryByRole('radio')).not.toBeInTheDocument();
    expect(within(pane).getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });

  it('?reconnect=<unknown id> shows no pane', async () => {
    await open('owner', `${PATH}?reconnect=00000000-0000-4000-8000-00000000dead`);
    await screen.findByRole('listitem', { name: 'GitHub connection' });
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
  });

  it('?reconnect=<id> of a connection whose plugin is not installed shows no pane', async () => {
    server.use(http.get('*/api/providers', () => HttpResponse.json([])));
    await open('owner', `${PATH}?reconnect=${connectionShowcase.jiraNeedsReconnect.id}`, seedNeedsReconnect);
    await heading();
    await screen.findByRole('listitem', { name: 'Jira connection' });
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
  });

  it.each([['?add=new'], ['?add=jira'], [`?reconnect=${connectionShowcase.jiraNeedsReconnect.id}`]])(
    'a viewer without connection:create with %s sees the list and no pane',
    async (query) => {
      await open('owner', `${PATH}${query}`, () => {
        seedNeedsReconnect();
        asReader();
      });
      await screen.findByRole('listitem', { name: 'GitHub connection' });
      expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    },
  );

  it('Close removes add and reconnect and keeps connected and connectError', async () => {
    const { user, router } = await open('owner', `${PATH}?add=jira&connectError=github&requestId=req_1`);
    await heading();
    const pane = await addPane();
    await user.click(within(pane).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('complementary')).not.toBeInTheDocument());
    const search = searchOf(router);
    expect(search.has('add')).toBe(false);
    expect(search.has('reconnect')).toBe(false);
    expect(search.get('connectError')).toBe('github');
    expect(search.get('requestId')).toBe('req_1');
  });

  it('?connected= shows the banner with the pane closed', async () => {
    await open('owner', `${PATH}?connected=github`);
    await heading();
    expect(await screen.findByRole('status')).toHaveTextContent('Connected GitHub.');
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
  });

  it('?connectError= shows the banner with the pane closed', async () => {
    await open('owner', `${PATH}?connectError=github`);
    await heading();
    expect(await screen.findByRole('alert')).toHaveTextContent('GitHub was not connected');
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
  });

  it('a form connect success closes the pane and clears add from the address', async () => {
    const { user, router } = await open('owner');
    await heading();
    const pane = await addPlugin(user, 'Jira');
    expect(searchOf(router).get('add')).toBe('jira');
    await user.type(within(pane).getByLabelText('Jira site'), 'https://harbor-labs.atlassian.net');
    await user.type(within(pane).getByLabelText('Account email'), 'kim.hale@harborlabs.dev');
    await user.type(within(pane).getByLabelText('API token'), 's3cret');
    await user.click(within(pane).getByRole('button', { name: 'Connect' }));
    expect(await screen.findByText('Connected Jira.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('complementary')).not.toBeInTheDocument());
    expect(searchOf(router).has('add')).toBe(false);
  });

  it('Add while Reconnect is open switches to Add on the plugin choices', async () => {
    const { user, router } = await open(
      'owner',
      `${PATH}?reconnect=${connectionShowcase.jiraNeedsReconnect.id}`,
      seedNeedsReconnect,
    );
    await heading();
    await reconnectPane();
    await user.click(screen.getByRole('button', { name: 'Add connector' }));
    const pane = await addPane();
    expect(within(pane).getByRole('radio', { name: /Jira/ })).toBeInTheDocument();
    const search = searchOf(router);
    expect(search.get('add')).toBe('new');
    expect(search.has('reconnect')).toBe(false);
  });

  it('Reconnect on another connection of the same plugin starts with empty fields', async () => {
    const SECOND_JIRA = 'c0000000-0000-4000-8000-0000000000a2';
    const seedTwo = () => {
      seedNeedsReconnect();
      mockDb.state.connections.push({
        ...connectionShowcase.jiraNeedsReconnect,
        id: SECOND_JIRA,
        accountName: 'second-jira-account',
        orgId: ids.org.acme,
        projectId: P,
      });
    };
    const { user, router } = await open(
      'owner',
      `${PATH}?reconnect=${connectionShowcase.jiraNeedsReconnect.id}`,
      seedTwo,
    );
    await heading();
    const first = await reconnectPane();
    await user.type(within(first).getByLabelText('Jira site'), 'https://typed-for-the-first.atlassian.net');
    const rows = await screen.findAllByRole('listitem', { name: 'Jira connection' });
    expect(rows).toHaveLength(2);
    // Pick the row by its connection (its own account name), not by its place in the list.
    const second = rows.find((row) => within(row).queryByText('second-jira-account') !== null);
    if (second === undefined) throw new Error('the second Jira connection row is missing');
    await user.click(within(second).getByRole('button', { name: 'Reconnect' }));
    await waitFor(() => expect(searchOf(router).get('reconnect')).toBe(SECOND_JIRA));
    const pane = await reconnectPane();
    expect(within(pane).getByLabelText('Jira site')).toHaveValue('');
  });

  it('closing the pane puts focus back on the Add connector button', async () => {
    const { user } = await open('owner');
    await heading();
    const add = await screen.findByRole('button', { name: 'Add connector' });
    await user.click(add);
    await addPane();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('complementary')).not.toBeInTheDocument());
    expect(add).toHaveFocus();
  });

  it("closing a Reconnect pane puts focus back on that row's Reconnect button", async () => {
    const { user } = await open('owner', PATH, seedNeedsReconnect);
    await heading();
    const row = await screen.findByRole('listitem', { name: 'Jira connection' });
    const reconnect = within(row).getByRole('button', { name: 'Reconnect' });
    await user.click(reconnect);
    await reconnectPane();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('complementary')).not.toBeInTheDocument());
    expect(reconnect).toHaveFocus();
  });

  it('Back on a plugin step returns to the plugin choices', async () => {
    const { user, router } = await open('owner');
    await heading();
    const pane = await addPlugin(user, 'Jira');
    await user.click(within(pane).getByRole('button', { name: 'Back to the choices' }));
    const choices = await addPane();
    expect(within(choices).getByRole('radio', { name: /Jira/ })).toBeInTheDocument();
    expect(searchOf(router).get('add')).toBe('new');
  });

  it('the browser Back from the plugin choices closes the pane', async () => {
    const { user, router } = await open('owner');
    await heading();
    await openChoices(user);
    await act(async () => router.history.back());
    await waitFor(() => expect(screen.queryByRole('complementary')).not.toBeInTheDocument());
  });

  it('the browser Back from a plugin step closes the pane', async () => {
    const { user, router } = await open('owner');
    await heading();
    await addPlugin(user, 'Jira');
    await act(async () => router.history.back());
    await waitFor(() => expect(screen.queryByRole('complementary')).not.toBeInTheDocument());
  });

  it('a failed connect keeps the pane open on the plugin step', async () => {
    server.use(
      http.post('*/api/projects/:projectId/connections', () =>
        HttpResponse.json({ title: 'Internal server error', status: 500 }, { status: 500 }),
      ),
    );
    const { user, router } = await open('owner');
    await heading();
    const pane = await addPlugin(user, 'Jira');
    await user.type(within(pane).getByLabelText('Jira site'), 'https://harbor-labs.atlassian.net');
    await user.type(within(pane).getByLabelText('Account email'), 'kim.hale@harborlabs.dev');
    await user.type(within(pane).getByLabelText('API token'), 's3cret');
    await user.click(within(pane).getByRole('button', { name: 'Connect' }));
    expect(await within(pane).findByText('Could not connect to Jira')).toBeInTheDocument();
    expect(within(pane).getByLabelText('API token')).toHaveValue('');
    expect(searchOf(router).get('add')).toBe('jira');
  });
});

/** The managed-webhook mock on the project: the provider fixture joins the catalog and `s` picks what it answers. */
const managedSeed =
  (s: ManagedWebhookScenario = {}) =>
  () => {
    applyManagedWebhookScenario(s);
    scenarios.projectConnections('managed-board', P);
  };

describe('managed webhook on the Connections page', () => {
  const openDialog = async (s: ManagedWebhookScenario = {}) => {
    const { user } = await open('owner', PATH, managedSeed(s));
    await heading();
    await user.click(await screen.findByRole('button', { name: 'Actions for Trello connection' }));
    await user.click(await screen.findByRole('button', { name: 'Configure webhook' }));
    const dialog = await screen.findByRole('dialog', { name: 'Configure webhook' });
    return { user, dialog };
  };
  const reads = () => seen.filter((p) => p.startsWith('GET') && p.endsWith('/webhook-configuration')).length;

  it('Create webhook posts the connection, toasts, keeps the dialog open on Active and reads everything again', async () => {
    const { user, dialog } = await openDialog();
    expect(await within(dialog).findByText('Not created')).toBeInTheDocument();
    const before = reads();
    const list = `GET /api/projects/${P}/connections`;
    const listBefore = seen.filter((p) => p === list).length;
    await user.click(within(dialog).getByRole('button', { name: 'Create webhook' }));
    expect(await screen.findByText('Webhook created.')).toBeInTheDocument();
    expect(seen).toContain(`POST /api/projects/${P}/webhooks`);
    expect(await within(dialog).findByText('Active on Trello')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Configure webhook' })).toBeInTheDocument();
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await waitFor(() => expect(seen.filter((p) => p === list).length).toBeGreaterThan(listBefore));
  });

  it('Remove from Trello on the current board toasts that the board is on Polling and shows Not created', async () => {
    const { user, dialog } = await openDialog({ status: 'active' });
    await user.click(await within(dialog).findByRole('button', { name: 'Remove from Trello' }));
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByText('Webhook removed. The board is on Polling.')).toBeInTheDocument();
    expect(seen.some((p) => p.startsWith(`DELETE /api/projects/${P}/webhooks/`))).toBe(true);
    expect(await within(dialog).findByText('Not created')).toBeInTheDocument();
  });

  it('removing an old-board webhook toasts plain "Webhook removed." and keeps the current one', async () => {
    const { user, dialog } = await openDialog({ status: 'active-and-old-board' });
    await user.click(await within(dialog).findByRole('button', { name: 'Remove the webhook on Backlog' }));
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByText('Webhook removed.')).toBeInTheDocument();
    expect(screen.queryByText('Webhook removed. The board is on Polling.')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(within(dialog).queryByRole('button', { name: 'Remove the webhook on Backlog' })).not.toBeInTheDocument(),
    );
    expect(within(dialog).getByText('Active on Trello')).toBeInTheDocument();
  });

  it('a 404 on remove shows the already-deleted notice, reads the status again and shows no success toast', async () => {
    const { user, dialog } = await openDialog({ status: 'gone' });
    await within(dialog).findByText('Active on Trello');
    const before = reads();
    await user.click(within(dialog).getByRole('button', { name: 'Remove from Trello' }));
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await within(dialog).findByText('This webhook was already deleted in Trello')).toBeInTheDocument();
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    expect(await within(dialog).findByText('Not created')).toBeInTheDocument();
    expect(screen.queryByText(/^Webhook removed/)).not.toBeInTheDocument();
  });

  it('a failed remove keeps the webhook Active and says nothing was changed', async () => {
    const { user, dialog } = await openDialog({ status: 'active', remove: 'fails' });
    await user.click(await within(dialog).findByRole('button', { name: 'Remove from Trello' }));
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(
      await within(dialog).findByText('Could not remove the webhook. Nothing was changed. Try again.'),
    ).toBeInTheDocument();
    expect(within(dialog).getByText('Active on Trello')).toBeInTheDocument();
    expect(screen.queryByText(/^Webhook removed/)).not.toBeInTheDocument();
  });

  it('BR-36 Reconnect warns that new credentials remove the webhook while the connection has one', async () => {
    const { user } = await open('owner', PATH, managedSeed({ status: 'active' }));
    await heading();
    await user.click(await screen.findByRole('button', { name: 'Actions for Trello connection' }));
    await user.click(await screen.findByRole('button', { name: 'Reconnect' }));
    const dialog = await reconnectPane();
    expect(within(dialog).getByText(/New credentials remove the webhook and set the board to Polling/)).toBeVisible();
  });

  it('BR-36 Reconnect shows no webhook warning while the connection has none', async () => {
    const { user } = await open('owner', PATH, managedSeed({ status: 'none' }));
    await heading();
    await user.click(await screen.findByRole('button', { name: 'Actions for Trello connection' }));
    await user.click(await screen.findByRole('button', { name: 'Reconnect' }));
    const dialog = await reconnectPane();
    expect(within(dialog).queryByText(/New credentials remove the webhook/)).toBeNull();
  });

  it('BR-38 Disconnect says the webhook is removed too and waits for no webhook check', async () => {
    const { user } = await open('owner', PATH, managedSeed({ status: 'active' }));
    await heading();
    await user.click(await screen.findByRole('button', { name: 'Actions for Trello connection' }));
    await user.click(await screen.findByRole('button', { name: 'Disconnect' }));
    const dialog = await screen.findByRole('dialog', { name: /Disconnect Trello/ });
    expect(
      within(dialog).getByText(
        'Agent Desk also removes its webhook from Trello. If Trello cannot be reached, delete it there.',
      ),
    ).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Disconnect' })).toBeEnabled();
  });

  it('with no board the link goes to the Repository and board tab, not the Agents tab', async () => {
    const { user } = await open('owner', PATH, () => {
      applyManagedWebhookScenario({});
      scenarios.projectConnections('managed-board-no-board', P);
    });
    await heading();
    await user.click(await screen.findByRole('button', { name: 'Actions for Trello connection' }));
    await user.click(await screen.findByRole('button', { name: 'Configure webhook' }));
    const dialog = await screen.findByRole('dialog', { name: 'Configure webhook' });
    const link = await within(dialog).findByRole('link', { name: /Repository and board/ });
    expect(link.getAttribute('href')).toMatch(/\/desk\/agent\?tab=github$/);
  });

  it('a failed create shows the reason the provider gave and stays Not created', async () => {
    const { user, dialog } = await openDialog({ create: 'unreachable' });
    await user.click(await within(dialog).findByRole('button', { name: 'Create webhook' }));
    expect(
      await within(dialog).findByText('Trello could not reach Agent Desk. It needs a public address.'),
    ).toBeInTheDocument();
    expect(within(dialog).getByText('Not created')).toBeInTheDocument();
    expect(screen.queryByText('Webhook created.')).not.toBeInTheDocument();
  });

  it('a failed status read shows Try again, never Not created, and Try again reads it', async () => {
    const { user, dialog } = await openDialog({ status: 'read-fails' });
    expect(await within(dialog).findByText('Could not check the webhook at Trello.')).toBeInTheDocument();
    expect(within(dialog).queryByText('Not created')).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Try again' }));
    // The managed body is a new dialog once the status is known.
    const again = await screen.findByRole('dialog', { name: 'Configure webhook' });
    expect(await within(again).findByText('Not created')).toBeInTheDocument();
  });

  it('reads the status only while the dialog is open', async () => {
    const { user, dialog } = await openDialog();
    await within(dialog).findByText('Not created');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const after = reads();
    window.dispatchEvent(new Event('visibilitychange'));
    await new Promise((r) => setTimeout(r, 50));
    expect(reads()).toBe(after);
  });

  it('a viewer without connection:create sees no Configure webhook menu', async () => {
    await open('owner', PATH, () => {
      managedSeed()();
      asReader();
    });
    await heading();
    await screen.findByRole('listitem', { name: 'Trello connection' });
    expect(screen.queryByRole('button', { name: 'Actions for Trello connection' })).not.toBeInTheDocument();
  });

  it('chooses the mutations from the provider data, not its id', async () => {
    const madeUp = { ...trelloManaged, id: 'acme-board', displayName: 'Acme Board' };
    server.use(
      http.get('*/api/providers', () => HttpResponse.json([madeUp])),
      http.get('*/api/projects/:projectId/connections/:connectionId/webhook-configuration', () =>
        HttpResponse.json({
          url: 'https://desk.example.test/webhooks/acme-board/o/c',
          values: [],
          steps: [],
          usesSecret: false,
          configured: false,
          configuredAt: null,
          lastEventAt: null,
          managed: {
            board: { path: 'Roadmap', name: 'Roadmap' },
            listensFor: 'card moves',
            webhooks: [],
            secretSet: true,
          },
        }),
      ),
    );
    const { user } = await open('owner', PATH, () => {
      managedSeed()();
      for (const c of mockDb.state.connections) if (c.provider === 'trello-managed') c.provider = 'acme-board';
    });
    await heading();
    await user.click(await screen.findByRole('button', { name: 'Actions for Acme Board connection' }));
    await user.click(await screen.findByRole('button', { name: 'Configure webhook' }));
    const dialog = await screen.findByRole('dialog', { name: 'Configure webhook' });
    await user.click(await within(dialog).findByRole('button', { name: 'Create webhook' }));
    await waitFor(() => expect(seen).toContain(`POST /api/projects/${P}/webhooks`));
  });
});

describe('mock connection-requests', () => {
  const start = (body: unknown) => {
    scenarios.onboarding('owner');
    return fetch(`http://localhost:3000/api/projects/${P}/connection-requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [ORG_HEADER]: ids.org.acme },
      body: JSON.stringify(body),
    });
  };

  it('the install URL carries the App slug when the setup has one', async () => {
    const res = await start({
      provider: 'github',
      method: 'app',
      setup: {
        appId: '1234567',
        slug: 'harbor-labs-desk',
        privateKey: '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n',
      },
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ url: 'https://github.invalid/install/harbor-labs-desk' });
  });

  it('the install URL has no slug segment when the setup has none', async () => {
    const res = await start({ provider: 'fake', method: 'install' });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ url: 'https://fake.invalid/install' });
  });
});
