import { render, screen, within } from '@testing-library/react';
import type { ProviderDto } from '@agentdesk/contracts';
import { describe, expect, it } from 'vitest';
import { providerFixtures } from '@/mocks/dto/providers';
import { ProjectNotices } from './ProjectNotices';

const pick = (id: string): ProviderDto => {
  const found = providerFixtures.find((p) => p.id === id);
  if (!found) throw new Error(`no provider fixture ${id}`);
  return found;
};
const jira = pick('jira');
const trello = pick('trello');
const none = { needsReconnect: [], unavailable: [] } as const;

describe('ProjectNotices', () => {
  it('renders nothing when every connection works', () => {
    const { container } = render(<ProjectNotices {...none} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('needs-reconnect banner says what happened and has "Open Connections"', () => {
    render(<ProjectNotices {...none} needsReconnect={[jira]} connectionsHref="/o/harbor-labs/settings/connections" />);
    const banner = screen.getByRole('status');
    expect(within(banner).getByText('Needs reconnect')).toBeInTheDocument();
    expect(
      within(banner).getByText('Jira no longer accepts this connection. Reconnect it to keep runs starting.'),
    ).toBeInTheDocument();
    expect(within(banner).getByRole('link', { name: 'Open Connections' })).toHaveAttribute(
      'href',
      '/o/harbor-labs/settings/connections',
    );
  });

  it('has no "Open Connections" without the right to connect (no link given)', () => {
    render(<ProjectNotices {...none} needsReconnect={[jira]} />);
    expect(screen.getByText('Needs reconnect')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open Connections' })).toBeNull();
  });

  it('unavailable banner names the provider and offers no action', () => {
    render(<ProjectNotices {...none} unavailable={[trello]} connectionsHref="/c" />);
    expect(screen.getByText('Trello is unavailable')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Trello is not installed on this deployment. Its projects keep their history; runs cannot start until an operator adds it back.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('shows one banner per provider and both kinds together', () => {
    render(<ProjectNotices {...none} needsReconnect={[jira]} unavailable={[trello]} connectionsHref="/c" />);
    expect(screen.getAllByRole('status')).toHaveLength(2);
  });
});

describe('ProjectNotices, connection missing', () => {
  it('TC-27.1: warns with the exact title and text and an "Open Connections" button for a manager', () => {
    render(
      <ProjectNotices
        {...none}
        missing={[{ provider: jira, kind: 'board' }]}
        connectionsHref="/o/harbor-labs/settings/connections"
      />,
    );
    const banner = screen.getByRole('status');
    expect(within(banner).getByText('Jira is not connected')).toBeInTheDocument();
    expect(
      within(banner).getByText(
        "This project's board connection was removed. Runs cannot start from it until an admin connects Jira again.",
      ),
    ).toBeInTheDocument();
    expect(within(banner).getByRole('link', { name: 'Open Connections' })).toHaveAttribute(
      'href',
      '/o/harbor-labs/settings/connections',
    );
  });

  it('TC-27.2: says the same with no button for someone who may not connect', () => {
    render(<ProjectNotices {...none} missing={[{ provider: jira, kind: 'repository' }]} />);
    expect(screen.getByText('Jira is not connected')).toBeInTheDocument();
    expect(
      screen.getByText(
        "This project's repository connection was removed. Runs cannot start from it until an admin connects Jira again.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open Connections' })).toBeNull();
  });

  it('TC-27.4: shows no notice when nothing is missing', () => {
    const { container } = render(<ProjectNotices {...none} missing={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('ProjectNotices, project sides', () => {
  const ASK = 'Ask an admin of this project to fix it.';
  const href = '/o/harbor/p/api/desk/connections';

  it.each([
    ['no_repository', 'No repository connected', 'No repository set. Runs cannot start.'],
    ['no_board', 'No board connected', 'No board set. No tickets will be picked up.'],
    [
      'git_access',
      'Git access needs reconnecting',
      'The repository connection no longer works. Project admins can fix it.',
    ],
  ] as const)('%s: an admin sees the text and "Open Connections"', (kind, title, body) => {
    render(<ProjectNotices {...none} notices={[kind]} connectionsHref={href} />);
    const banner = screen.getByRole('status');
    expect(within(banner).getByText(title)).toBeInTheDocument();
    expect(within(banner).getByText(body)).toBeInTheDocument();
    expect(within(banner).getByRole('link', { name: 'Open Connections' })).toHaveAttribute('href', href);
    expect(within(banner).queryByText(ASK)).toBeNull();
  });

  it.each(['no_repository', 'no_board', 'git_access'] as const)(
    'BR-57: %s: without connectionsHref the notice says "Ask an admin of this project to fix it." and has no link',
    (kind) => {
      render(<ProjectNotices {...none} notices={[kind]} />);
      expect(screen.getByText(ASK)).toBeInTheDocument();
      expect(screen.queryByRole('link')).toBeNull();
    },
  );

  it('BR-57: a needs-reconnect notice for a member says to ask an admin', () => {
    render(<ProjectNotices {...none} needsReconnect={[jira]} />);
    expect(screen.getByText(ASK)).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });
});
