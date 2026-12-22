import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { agentRowViews } from '@/mocks';
import { projectConnectionItems } from '@/mocks/dto/connections';
import { providerFixtures } from '@/mocks/dto/providers';
import { PLUGIN_KINDS, ProjectPluginList, type PluginKind, type ProjectPluginListProps } from './ProjectPluginList';

const { githubRepositoryOnly, githubBoth, jiraBoardOnly } = projectConnectionItems;
const agents = agentRowViews.slice(0, 2);
const all = new Set<PluginKind>(PLUGIN_KINDS);

function setup(props: Partial<ProjectPluginListProps> = {}) {
  const handlers = {
    onToggleKind: vi.fn(),
    onEditAgent: vi.fn(),
    onTestAgent: vi.fn(),
    onSetDefaultAgent: vi.fn(),
    onDeleteAgent: vi.fn(),
    onReconnect: vi.fn(),
    onDisconnect: vi.fn(),
    onRetry: vi.fn(),
  };
  render(
    <ProjectPluginList
      state="ready"
      agents={agents}
      connections={[jiraBoardOnly, githubBoth, githubRepositoryOnly]}
      providers={providerFixtures}
      kinds={all}
      canManageAgents
      canManageConnections
      canMapUsers
      providerUsersHref={(id) => `/people/${id}`}
      {...handlers}
      {...props}
    />,
  );
  return handlers;
}

describe('ProjectPluginList banner slot', () => {
  it('renders the banner first inside the Connectors list region', () => {
    setup({ banner: <p>Setup warning slot</p> });
    const region = screen.getByRole('region', { name: 'Connectors list' });
    const banner = within(region).getByText('Setup warning slot');
    expect(region.firstElementChild).toBe(banner);
  });
});

describe('ProjectPluginList removed plugin', () => {
  const removed = {
    ...githubRepositoryOnly,
    id: 'conn-removed',
    provider: 'removed-plugin',
    health: 'unavailable' as const,
    capabilities: { code: false, board: false },
    usedBy: { code: false, board: false },
  };

  it.each([['repo'], ['board']] as const)('shows a kindless row as Unavailable under %s', (kind) => {
    setup({ agents: [], connections: [removed], kinds: new Set<PluginKind>([kind]) });
    const row = within(screen.getByRole('region', { name: 'Connectors list' })).getByRole('listitem');
    expect(within(row).getByText('Unavailable')).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: 'Reconnect' })).toBeNull();
    expect(within(row).queryByText('Repository')).toBeNull();
    expect(within(row).queryByText('Board')).toBeNull();
  });

  it('hides a kindless row when only Agent is on', () => {
    setup({ connections: [removed], kinds: new Set<PluginKind>(['agent']) });
    expect(screen.queryByText('Unavailable')).toBeNull();
  });
});

describe('ProjectPluginList', () => {
  it('shows a type chip on every row, agents first', () => {
    setup();
    const rows = within(screen.getByRole('region', { name: 'Connectors list' })).getAllByRole('listitem');
    expect(rows).toHaveLength(agents.length + 3);
    expect(within(rows[0]!).getByText('Agent')).toBeInTheDocument();
    expect(within(rows[agents.length]!).getAllByText('Repository').length).toBeGreaterThan(0);
    expect(within(rows[rows.length - 1]!).getAllByText('Board').length).toBeGreaterThan(0);
  });

  it('shows one filter chip per kind with aria-pressed, and toggles one on click', async () => {
    const h = setup({ kinds: new Set<PluginKind>(['agent', 'repo']) });
    expect(screen.getByRole('button', { name: 'Agent' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Repository' })).toHaveAttribute('aria-pressed', 'true');
    const board = screen.getByRole('button', { name: 'Board' });
    expect(board).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(board);
    expect(h.onToggleKind).toHaveBeenCalledWith('board');
  });

  it('keeps the last kind that is on', async () => {
    const h = setup({ kinds: new Set<PluginKind>(['agent']) });
    await userEvent.click(screen.getByRole('button', { name: 'Agent' }));
    expect(h.onToggleKind).not.toHaveBeenCalled();
  });

  it('leaves out the Agent chip and agent rows without agent:read', () => {
    setup({ agents: undefined });
    expect(screen.queryByRole('button', { name: 'Agent' })).toBeNull();
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
  });

  it('shows skeleton rows labelled Loading connectors while loading', () => {
    setup({ state: 'loading', agents: [], connections: [] });
    expect(screen.getByRole('status', { name: 'Loading connectors' })).toHaveAttribute('aria-busy', 'true');
  });

  it('shows the empty state without its own Add connector button', () => {
    setup({ agents: [], connections: [] });
    expect(screen.getByText('No connectors yet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add connector' })).toBeNull();
  });

  it('says No connectors of these kinds yet when a filter hides everything', () => {
    setup({ agents: [], kinds: new Set<PluginKind>(['agent', 'repo']), connections: [jiraBoardOnly] });
    expect(screen.getByText('No connectors of these kinds yet')).toBeInTheDocument();
  });

  it('keeps loaded rows beside a failed source and retries', async () => {
    const h = setup({ agents: undefined, failed: 'agents' });
    expect(screen.getByText(/Agents could not be loaded\./)).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(h.onRetry).toHaveBeenCalledTimes(1);
  });

  it('names the failed connections source', () => {
    setup({ connections: [], failed: 'connections' });
    expect(screen.getByText(/Repositories and boards could not be loaded\./)).toBeInTheDocument();
    expect(screen.queryByText('No connectors yet')).toBeNull();
  });

  it('labels the list region Connectors list', () => {
    setup();
    expect(screen.getByRole('region', { name: 'Connectors list' })).toBeInTheDocument();
  });
});

describe('ProjectPluginList, runs refused', () => {
  it('BR-32: a connection whose id is in runsRefusedConnectionIds gets the marker, the others do not', () => {
    setup({ runsRefusedConnectionIds: new Set([githubBoth.id]) });
    expect(screen.getAllByText("Runs can't use this")).toHaveLength(1);
    const [first, second] = screen.getAllByRole('listitem', { name: 'GitHub connection' });
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    // The list shows githubBoth before githubRepositoryOnly.
    if (first && second) {
      expect(within(first).getByText("Runs can't use this")).toBeInTheDocument();
      expect(within(second).queryByText("Runs can't use this")).toBeNull();
    }
  });

  it('BR-32: with no ids there is no marker', () => {
    setup();
    expect(screen.queryByText("Runs can't use this")).toBeNull();
  });
});
