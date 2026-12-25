import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { RepoBlock } from './RepoBlock';

const base = { owner: 'harbor-labs', name: 'invoicer-api', branch: 'main', repoUrl: 'https://example.com/r' };
const repoSide = () => screen.getByRole('region', { name: 'Repository' });
const boardSide = () => screen.getByRole('region', { name: 'Board' });

describe('RepoBlock', () => {
  it('names the repository side with an icon, not a heading, and shows owner/name on one line', () => {
    render(<RepoBlock {...base} />);
    expect(screen.queryByText('Repository', { exact: true })).toBeNull();
    expect(within(repoSide()).getByRole('img', { name: 'Repository' })).toBeInTheDocument();
    expect(repoSide()).toHaveTextContent('harbor-labs/invoicer-api');
  });

  it('puts the full repository and branch in the tooltip', () => {
    render(<RepoBlock {...base} />);
    expect(within(repoSide()).getByTitle('harbor-labs/invoicer-api · main')).toBeInTheDocument();
  });

  it('reads the branch to screen readers only, and leaves it out when there is none', () => {
    const { rerender } = render(<RepoBlock {...base} />);
    expect(repoSide()).toHaveTextContent('branch main');
    rerender(<RepoBlock {...base} branch={null} />);
    expect(repoSide()).not.toHaveTextContent('main');
  });

  it('shows one green dot named Connected when the side works, and no status text', () => {
    render(<RepoBlock {...base} status={{ tone: 'ok', text: 'Connected' }} />);
    expect(within(repoSide()).getByRole('img', { name: 'Connected' })).toBeInTheDocument();
    expect(screen.queryByText('Connected')).toBeNull();
  });

  it('keeps the working status text as the dot tooltip', () => {
    render(<RepoBlock {...base} status={{ tone: 'ok', text: 'Polling every 30 min' }} />);
    expect(within(repoSide()).getByRole('img', { name: 'Connected' })).toHaveAttribute('title', 'Polling every 30 min');
  });

  it.each([
    ['warn', 'Webhooks silent'],
    ['err', 'Polling failed'],
    ['off', 'Unavailable'],
  ] as const)('shows the %s status text when the side is not working', (tone, text) => {
    render(<RepoBlock {...base} status={{ tone, text }} />);
    expect(within(repoSide()).getByText(text)).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'Connected' })).toBeNull();
  });

  it('renders the name as plain text when there is no repository URL', () => {
    const { container } = render(<RepoBlock {...base} repoUrl="" />);
    expect(container.querySelector('a')).toBeNull();
    expect(repoSide()).toHaveTextContent('harbor-labs/invoicer-api');
  });

  it('has no separate Open repository link; the repository name is the link, in a new tab', () => {
    render(<RepoBlock {...base} />);
    expect(screen.queryByRole('link', { name: 'Open repository' })).toBeNull();
    const link = screen.getByRole('link', { name: 'harbor-labs / invoicer-api' });
    expect(link).toHaveAttribute('href', 'https://example.com/r');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')).toContain('noreferrer');
    expect(link.querySelector('svg')).not.toBeNull();
  });

  it('links a side whose connection is not working to Connections when given connectionsHref', () => {
    render(
      <RepoBlock
        {...base}
        status={{ tone: 'warn', text: 'Needs reconnect', connection: true }}
        connectionsHref="/o/acme/p/p1/desk/connections"
      />,
    );
    expect(screen.getByRole('link', { name: 'Needs reconnect' })).toHaveAttribute(
      'href',
      '/o/acme/p/p1/desk/connections',
    );
  });

  it('keeps a trigger warning as plain text: the connection itself works', () => {
    render(<RepoBlock {...base} status={{ tone: 'warn', text: 'Webhooks silent' }} connectionsHref="/c" />);
    expect(screen.getByText('Webhooks silent')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Webhooks silent' })).toBeNull();
  });

  it('shows the problem as plain text without connectionsHref (no Connections right)', () => {
    render(<RepoBlock {...base} status={{ tone: 'warn', text: 'Needs reconnect', connection: true }} />);
    expect(screen.getByText('Needs reconnect')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Needs reconnect' })).toBeNull();
  });
});

describe('RepoBlock board line', () => {
  const board = { provider: 'Jira', owner: 'harbor-labs.atlassian.net', name: 'ACME', health: 'working' } as const;

  it('shows the board as owner/name on one line, named by an icon, with the provider in the tooltip', () => {
    render(<RepoBlock {...base} board={board} />);
    expect(screen.queryByText('Board', { exact: true })).toBeNull();
    expect(within(boardSide()).getByRole('img', { name: 'Board' })).toBeInTheDocument();
    expect(boardSide()).toHaveTextContent('harbor-labs.atlassian.net/ACME');
    expect(within(boardSide()).getByTitle('Jira · harbor-labs.atlassian.net/ACME')).toBeInTheDocument();
  });

  it('links the board name to its url in a new tab with the external icon', () => {
    render(<RepoBlock {...base} board={{ ...board, url: 'https://example.com/b' }} />);
    const link = within(boardSide()).getByRole('link');
    expect(link).toHaveAttribute('href', 'https://example.com/b');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')).toContain('noreferrer');
    expect(link).toHaveTextContent('harbor-labs.atlassian.net/ACME');
    expect(link.querySelector('svg')).not.toBeNull();
  });

  it('links "Same repository" to the board page when the board is the repository itself', () => {
    const same = { provider: 'GitHub', owner: 'harbor-labs', name: 'invoicer-api', health: 'working' } as const;
    render(<RepoBlock {...base} board={{ ...same, sameRepository: true, url: 'https://example.com/r/issues' }} />);
    expect(within(boardSide()).getByRole('link', { name: 'Same repository' })).toHaveAttribute(
      'href',
      'https://example.com/r/issues',
    );
  });

  it('leaves the board name plain text when it has no url', () => {
    render(<RepoBlock {...base} board={board} />);
    expect(within(boardSide()).queryByRole('link')).toBeNull();
  });

  it('shows the name alone when the board has no owner', () => {
    render(<RepoBlock {...base} board={{ provider: 'Jira', name: 'OPS', health: 'working' }} />);
    expect(within(boardSide()).getByTitle('Jira · OPS')).toHaveTextContent(/^OPS$/);
  });

  it('reads "Same repository" when the board is the repository itself', () => {
    render(
      <RepoBlock
        {...base}
        board={{
          provider: 'GitHub',
          owner: 'harbor-labs',
          name: 'invoicer-api',
          health: 'working',
          sameRepository: true,
        }}
      />,
    );
    expect(within(boardSide()).getByText('Same repository')).toBeInTheDocument();
    expect(boardSide()).not.toHaveTextContent('harbor-labs');
  });

  it('has no board side when the project has no board line', () => {
    render(<RepoBlock {...base} />);
    expect(screen.queryByRole('region', { name: 'Board' })).toBeNull();
  });

  it.each([
    ['needs_reconnect', 'Needs reconnect'],
    ['unavailable', 'Unavailable'],
  ] as const)('reads %s as "%s" for the board', (health, text) => {
    render(<RepoBlock {...base} board={{ ...board, health }} />);
    expect(within(boardSide()).getByText(text)).toBeInTheDocument();
  });

  it('shows the green dot for a working board', () => {
    render(<RepoBlock {...base} board={board} />);
    expect(within(boardSide()).getByRole('img', { name: 'Connected' })).toBeInTheDocument();
  });

  it('only the side whose plugin is removed reads Unavailable: the board', () => {
    render(
      <RepoBlock {...base} status={{ tone: 'ok', text: 'Connected' }} board={{ ...board, health: 'unavailable' }} />,
    );
    expect(screen.getAllByText('Unavailable')).toHaveLength(1);
    expect(within(boardSide()).getByText('Unavailable')).toBeInTheDocument();
    expect(within(repoSide()).getByRole('img', { name: 'Connected' })).toBeInTheDocument();
  });

  it('only the side whose plugin is removed reads Unavailable: the repository', () => {
    render(<RepoBlock {...base} status={{ tone: 'off', text: 'Unavailable' }} board={board} />);
    expect(within(repoSide()).getByText('Unavailable')).toBeInTheDocument();
    expect(screen.getAllByText('Unavailable')).toHaveLength(1);
    expect(within(boardSide()).getByRole('img', { name: 'Connected' })).toBeInTheDocument();
  });

  it('links a board that needs reconnecting to Connections when given connectionsHref', () => {
    render(<RepoBlock {...base} board={{ ...board, health: 'needs_reconnect' }} connectionsHref="/c" />);
    expect(within(boardSide()).getByRole('link', { name: 'Needs reconnect' })).toHaveAttribute('href', '/c');
  });
});
