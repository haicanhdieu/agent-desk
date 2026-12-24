import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectConnectionItemDto } from '@agentdesk/contracts';
import { connectionShowcase, projectConnectionItems } from '@/mocks/dto/connections';
import { providerFixtures } from '@/mocks/dto/providers';
import { CapabilityChips } from './CapabilityChips';
import { ConnectionRow } from './ConnectionRow';

const provider = (id: string) => {
  const found = providerFixtures.find((p) => p.id === id);
  if (!found) throw new Error(`no provider fixture ${id}`);
  return found;
};
const jira = provider('jira');
const github = provider('github');
const { githubWorking, jiraWorking, jiraNeedsReconnect, trelloUnavailable } = connectionShowcase;

describe('ConnectionRow', () => {
  it('renders the kind chips in the neutral tone, not the idle one', () => {
    render(
      <ConnectionRow
        connection={githubWorking}
        provider={github}
        canManage
        onReconnect={vi.fn()}
        typeLabels={['Source']}
      />,
    );
    expect(screen.getByText('Source').className).not.toMatch(/idle/);
  });

  it('shows "Needs reconnect" with the message and a Reconnect button only when canManage', async () => {
    const onReconnect = vi.fn();
    const { rerender } = render(
      <ConnectionRow connection={jiraNeedsReconnect} provider={jira} canManage onReconnect={onReconnect} />,
    );
    expect(screen.getByText('Needs reconnect')).toBeInTheDocument();
    expect(
      screen.getByText('Jira no longer accepts this connection. Reconnect it to keep runs starting.'),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(onReconnect).toHaveBeenCalledWith(jiraNeedsReconnect);

    rerender(
      <ConnectionRow connection={jiraNeedsReconnect} provider={jira} canManage={false} onReconnect={onReconnect} />,
    );
    expect(screen.getByText('Needs reconnect')).toBeInTheDocument();
    expect(
      screen.getByText('Jira no longer accepts this connection. Reconnect it to keep runs starting.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Actions for/ })).toBeNull();
  });

  it('a needs-reconnect connection whose plugin is turned off says it is turned off, not to reconnect', () => {
    render(
      <ConnectionRow connection={jiraNeedsReconnect} provider={jira} canManage onReconnect={vi.fn()} pluginDisabled />,
    );
    expect(screen.getByText('Jira is turned off. Existing settings are kept.')).toBeInTheDocument();
    expect(screen.queryByText(/Reconnect it to keep runs starting/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
  });

  it('for a person connection shows "as {login}"', () => {
    const { rerender } = render(
      <ConnectionRow connection={jiraWorking} provider={jira} canManage onReconnect={vi.fn()} />,
    );
    expect(screen.getByText('API token, as kim.hale@harborlabs.dev')).toBeInTheDocument();
    rerender(<ConnectionRow connection={githubWorking} provider={github} canManage onReconnect={vi.fn()} />);
    expect(screen.getByText('GitHub App install')).toBeInTheDocument();
    expect(screen.queryByText(/, as /)).toBeNull();
  });

  it('shows the account, who connected it, the capabilities and Working for a connection that works', () => {
    render(<ConnectionRow connection={githubWorking} provider={github} canManage onReconnect={vi.fn()} />);
    expect(screen.getByText('GitHub')).toBeInTheDocument();
    expect(screen.getByText('harbor-labs')).toBeInTheDocument();
    expect(screen.getByText('Connected by Kim Hale')).toBeInTheDocument();
    expect(screen.getByText('Working')).toBeInTheDocument();
    const chips = screen.getByRole('list', { name: 'Capabilities of GitHub' });
    expect(
      within(chips)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Repository', 'Board']);
  });

  it('shows the logo when the provider has one', () => {
    const { container } = render(
      <ConnectionRow connection={githubWorking} provider={github} canManage onReconnect={vi.fn()} />,
    );
    expect(container.querySelector('.tile svg path')).not.toBeNull();
  });

  it('shows initials when it has none', () => {
    const { container } = render(
      <ConnectionRow connection={githubWorking} provider={{ ...github, logo: null }} canManage onReconnect={vi.fn()} />,
    );
    expect(container.querySelector('.tile svg')).toBeNull();
    expect(screen.getByText('GH')).toBeInTheDocument();
  });

  it('names the stacked lines for the phone card', () => {
    const { container } = render(
      <ConnectionRow connection={jiraWorking} provider={jira} canManage onReconnect={vi.fn()} />,
    );
    const lines = [...container.querySelectorAll('[data-label]')].map((el) => el.getAttribute('data-label'));
    expect(lines).toEqual(['Account', 'Tools', 'Made with', 'Status']);
  });

  it('reads Unavailable for a provider that is not installed, with no way to reconnect', () => {
    render(<ConnectionRow connection={trelloUnavailable} provider={null} canManage onReconnect={vi.fn()} />);
    expect(screen.getByText('Trello')).toBeInTheDocument();
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Trello is not installed on this deployment. Its projects keep their history; runs cannot start until an operator adds it back.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('says a removed plugin is not installed, not that it is turned off, even when the list marks it disabled', () => {
    render(
      <ConnectionRow connection={trelloUnavailable} provider={null} canManage onReconnect={vi.fn()} pluginDisabled />,
    );
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Trello is not installed on this deployment. Its projects keep their history; runs cannot start until an operator adds it back.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/is turned off/)).toBeNull();
  });

  it('reads "did not answer" for an installed provider that is unavailable', () => {
    render(
      <ConnectionRow
        connection={{ ...githubWorking, health: 'unavailable' }}
        provider={github}
        canManage
        onReconnect={vi.fn()}
      />,
    );
    expect(screen.getByText('GitHub did not answer. Agent Desk will check again.')).toBeInTheDocument();
  });

  it('opens a row menu whose Reconnect asks to reconnect', async () => {
    const onReconnect = vi.fn();
    render(<ConnectionRow connection={githubWorking} provider={github} canManage onReconnect={onReconnect} />);
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Actions for GitHub connection' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Reconnect' }));
    expect(onReconnect).toHaveBeenCalledWith(githubWorking);
  });

  it('draws text only: markup in the account name is shown, not parsed', () => {
    const { container } = render(
      <ConnectionRow
        connection={{ ...githubWorking, accountName: '<img src=x onerror=alert(1)>' }}
        provider={github}
        canManage
        onReconnect={vi.fn()}
      />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
  });
});

describe('ConnectionRow, project connection', () => {
  const {
    githubBoth,
    githubRepositoryOnly,
    jiraBoardOnly,
    githubNotUsed,
    trelloUnavailable: trelloItem,
  } = projectConnectionItems;
  const row = (connection: ProjectConnectionItemDto, over: Partial<Parameters<typeof ConnectionRow>[0]> = {}) => (
    <ConnectionRow
      connection={connection}
      provider={connection.provider === 'github' ? github : jira}
      canManage
      onReconnect={vi.fn()}
      {...over}
    />
  );

  it.each([
    [githubBoth, 'Repository and board'],
    [githubRepositoryOnly, 'Repository'],
    [jiraBoardOnly, 'Board'],
    [githubNotUsed, 'Not used'],
  ])('says what it is used for', (connection, label) => {
    const { container } = render(row(connection));
    expect(container.querySelector('[data-label="Used for"]')).toHaveTextContent(`Used for: ${label}`);
  });

  it('names the stacked lines for the phone card', () => {
    const { container } = render(row(githubBoth));
    const lines = [...container.querySelectorAll('[data-label]')].map((el) => el.getAttribute('data-label'));
    expect(lines).toEqual(['Account', 'Used for', 'Made with', 'Status']);
  });

  it('renders display value pairs', () => {
    render(row(githubBoth));
    expect(screen.getByText('App ID: 1234567')).toBeInTheDocument();
    expect(screen.getByText('App slug: harbor-labs-desk')).toBeInTheDocument();
    expect(screen.getByText('Private key: set')).toBeInTheDocument();
  });

  it('renders no display value line when there are none', () => {
    render(row(jiraBoardOnly));
    expect(screen.queryByText(/App ID/)).toBeNull();
    expect(screen.queryByRole('list', { name: 'Details' })).toBeNull();
  });

  it('BR-36: says no people are mapped yet when the count is zero, and nothing otherwise', () => {
    const { rerender } = render(row(githubBoth, { mappingCount: 0 }));
    expect(screen.getByText('No people mapped yet')).toBeInTheDocument();
    rerender(row(githubBoth, { mappingCount: 2 }));
    expect(screen.queryByText('No people mapped yet')).toBeNull();
    rerender(row(githubBoth));
    expect(screen.queryByText('No people mapped yet')).toBeNull();
  });

  it('the menu has Reconnect, Provider users and Disconnect, each calling its handler', async () => {
    const onReconnect = vi.fn();
    const onProviderUsers = vi.fn();
    const onDisconnect = vi.fn();
    render(row(githubBoth, { onReconnect, onProviderUsers, onDisconnect }));
    await userEvent.click(screen.getByRole('button', { name: 'Actions for GitHub connection' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    expect(onDisconnect).toHaveBeenCalledWith(githubBoth);
    await userEvent.click(screen.getByRole('button', { name: 'Actions for GitHub connection' }));
    expect(await screen.findByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Provider users' })).toBeInTheDocument();
  });

  it('BR-2: the menu lists Configure webhook, which calls its handler; there is no Register again', async () => {
    const onConfigureWebhook = vi.fn();
    render(row(githubBoth, { onConfigureWebhook, onProviderUsers: vi.fn(), onDisconnect: vi.fn() }));
    await userEvent.click(screen.getByRole('button', { name: 'Actions for GitHub connection' }));
    expect(screen.queryByRole('button', { name: /register again/i })).toBeNull();
    await userEvent.click(await screen.findByRole('button', { name: 'Configure webhook' }));
    expect(onConfigureWebhook).toHaveBeenCalledWith(githubBoth);
  });

  it('BR-6: Configure webhook is not in the menu without the manage permission', async () => {
    render(row(githubBoth, { canManage: false, onConfigureWebhook: vi.fn(), onProviderUsers: vi.fn() }));
    await userEvent.click(screen.getByRole('button', { name: 'Actions for GitHub connection' }));
    expect(await screen.findByRole('button', { name: 'Provider users' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Configure webhook' })).toBeNull();
  });

  it('Configure webhook is not in the menu when the connection cannot take webhooks', async () => {
    const off = { ...githubBoth, webhook: { available: false, configured: false, configuredAt: null } };
    render(row(off, { onConfigureWebhook: vi.fn(), onProviderUsers: vi.fn() }));
    await userEvent.click(screen.getByRole('button', { name: 'Actions for GitHub connection' }));
    expect(await screen.findByRole('button', { name: 'Provider users' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Configure webhook' })).toBeNull();
  });

  it('Disconnect needs the manage permission; Provider users needs canMapUsers', async () => {
    render(row(githubBoth, { canManage: false, onDisconnect: vi.fn(), onProviderUsers: vi.fn(), canMapUsers: false }));
    expect(screen.queryByRole('button', { name: /^Actions for/ })).toBeNull();
  });

  it('an unavailable connection can still be disconnected', async () => {
    const onDisconnect = vi.fn();
    render(
      <ConnectionRow
        connection={trelloItem}
        provider={null}
        canManage
        onReconnect={vi.fn()}
        onDisconnect={onDisconnect}
      />,
    );
    expect(
      screen.getByText(
        'Trello is not installed on this deployment. Its projects keep their history; runs cannot start until an operator adds it back.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Actions for Trello connection' }));
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
    await userEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    expect(onDisconnect).toHaveBeenCalledWith(trelloItem);
  });
});

describe('ConnectionRow, Provider users', () => {
  it('offers "Provider users" in the row menu of a working connection when the viewer may read mappings', async () => {
    const onProviderUsers = vi.fn();
    render(
      <ConnectionRow
        connection={githubWorking}
        provider={github}
        canManage
        onReconnect={vi.fn()}
        onProviderUsers={onProviderUsers}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Actions for GitHub connection' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Provider users' }));
    expect(onProviderUsers).toHaveBeenCalledWith(githubWorking);
  });

  it('offers it without the manage permission, and no Reconnect with it', async () => {
    render(
      <ConnectionRow
        connection={githubWorking}
        provider={github}
        canManage={false}
        onReconnect={vi.fn()}
        onProviderUsers={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Actions for GitHub connection' }));
    expect(await screen.findByRole('button', { name: 'Provider users' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
  });

  it('hides it for a viewer who may not read mappings (no handler)', async () => {
    render(<ConnectionRow connection={githubWorking} provider={github} canManage onReconnect={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Actions for GitHub connection' }));
    await screen.findByRole('button', { name: 'Reconnect' });
    expect(screen.queryByRole('button', { name: 'Provider users' })).toBeNull();
  });

  it('hides it on a connection that needs reconnecting', async () => {
    render(
      <ConnectionRow
        connection={jiraNeedsReconnect}
        provider={jira}
        canManage
        onReconnect={vi.fn()}
        onProviderUsers={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Actions for Jira connection' }));
    expect(screen.queryByRole('button', { name: 'Provider users' })).toBeNull();
  });
});

describe('CapabilityChips', () => {
  it('lists only the capabilities the provider has, named for the provider', () => {
    render(<CapabilityChips providerName="Jira" capabilities={{ code: false, board: true }} />);
    const list = screen.getByRole('list', { name: 'Capabilities of Jira' });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Board']);
  });
});

describe('ConnectionRow, row menu placement', () => {
  it('opens the actions menu upward when it does not fit under a row near the bottom of the viewport', async () => {
    const innerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 });
    const box = { top: 540, bottom: 570, right: 900, left: 860, x: 860, y: 540, width: 40, height: 30 };
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      ...box,
      toJSON: () => ({}),
    });
    try {
      render(
        <ConnectionRow
          connection={projectConnectionItems.jiraBoardOnly}
          provider={jira}
          canManage
          onReconnect={vi.fn()}
          onDisconnect={vi.fn()}
        />,
      );
      await userEvent.click(screen.getByRole('button', { name: 'Actions for Jira connection' }));
      const menu = screen.getByRole('dialog', { name: 'Actions for Jira connection' });
      expect(menu.style.bottom).not.toBe('');
      expect(menu.style.top).toBe('');
    } finally {
      rect.mockRestore();
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight });
    }
  });
});

describe('ConnectionRow, runs refused', () => {
  const gitlab = provider('gitlab');
  const { gitlabPersonalWorking } = projectConnectionItems;
  const REASON =
    "Runs can't use it here: it holds a personal token, and a run could act as its owner. Reconnect it another way, or ask your operator to set RUN_ALLOW_PERSON_TOKENS=true on the api and the worker.";

  it('BR-32: a connection runs refuse shows the err status with the tooltip and the screen-reader reason', () => {
    render(
      <ConnectionRow
        connection={gitlabPersonalWorking}
        provider={gitlab}
        canManage
        onReconnect={vi.fn()}
        runsRefused
      />,
    );
    const marker = screen.getByText("Runs can't use this");
    expect(marker.closest('[title]')).toHaveAttribute('title', REASON);
    expect(screen.getByText(REASON)).toHaveClass('sr-only');
    expect(screen.getByText('Working')).toBeInTheDocument();
  });

  it('BR-32: no marker when runs are not refused', () => {
    render(<ConnectionRow connection={gitlabPersonalWorking} provider={gitlab} canManage onReconnect={vi.fn()} />);
    expect(screen.queryByText("Runs can't use this")).toBeNull();
  });

  it('BR-32: the disabled-plugin status wins over the marker', () => {
    render(
      <ConnectionRow
        connection={gitlabPersonalWorking}
        provider={gitlab}
        canManage
        onReconnect={vi.fn()}
        runsRefused
        pluginDisabled
      />,
    );
    expect(screen.queryByText("Runs can't use this")).toBeNull();
  });
});
