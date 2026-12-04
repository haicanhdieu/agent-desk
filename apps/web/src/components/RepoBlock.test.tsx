import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { RepoBlock } from './RepoBlock';

const base = { owner: 'harbor-labs', name: 'invoicer-api', branch: 'main', repoUrl: 'https://example.com/r' };

describe('RepoBlock', () => {
  it('shows the heading, owner, name and branch', () => {
    render(<RepoBlock {...base} />);
    expect(screen.getByText('Repository')).toBeInTheDocument();
    expect(screen.getByText(/harbor-labs/)).toBeInTheDocument();
    expect(screen.getByText('invoicer-api')).toBeInTheDocument();
    expect(screen.getByText('main')).toBeInTheDocument();
  });

  it('omits the branch line when there is no branch', () => {
    render(<RepoBlock {...base} branch={null} />);
    expect(screen.queryByText('main')).toBeNull();
  });

  it.each([
    ['ok', 'Connected'],
    ['warn', 'Webhooks silent'],
    ['err', 'Polling failed'],
  ] as const)('shows the %s status text', (tone, text) => {
    render(<RepoBlock {...base} status={{ tone, text }} />);
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('links to the repository in a new tab', () => {
    render(<RepoBlock {...base} />);
    const link = screen.getByRole('link', { name: 'Open repository' });
    expect(link).toHaveAttribute('href', 'https://example.com/r');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')).toContain('noreferrer');
  });
});

describe('RepoBlock board line', () => {
  const board = { provider: 'Jira', account: 'harbor-labs.atlassian.net', name: 'ACME', health: 'working' } as const;

  it('shows "{Provider} · {account} / {board}" under a Board heading', () => {
    render(<RepoBlock {...base} board={board} />);
    expect(screen.getByText('Board')).toBeInTheDocument();
    expect(screen.getByText('Jira · harbor-labs.atlassian.net /')).toBeInTheDocument();
    expect(screen.getByText('ACME')).toBeInTheDocument();
  });

  it('has no Board heading when the project has no board line', () => {
    render(<RepoBlock {...base} />);
    expect(screen.queryByText('Board')).toBeNull();
  });

  it.each([
    ['working', 'Connected'],
    ['needs_reconnect', 'Needs reconnect'],
    ['unavailable', 'Unavailable'],
  ] as const)('reads %s as "%s" for the board', (health, text) => {
    render(<RepoBlock {...base} board={{ ...board, health }} />);
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('only the side whose plugin is removed reads Unavailable: the board', () => {
    render(
      <RepoBlock {...base} status={{ tone: 'ok', text: 'Connected' }} board={{ ...board, health: 'unavailable' }} />,
    );
    expect(screen.getAllByText('Unavailable')).toHaveLength(1);
    expect(screen.getAllByText('Connected')).toHaveLength(1);
    const boardGroup = screen.getByRole('region', { name: 'Board' });
    expect(within(boardGroup).getByText('Unavailable')).toBeInTheDocument();
  });

  it('only the side whose plugin is removed reads Unavailable: the repository', () => {
    render(<RepoBlock {...base} status={{ tone: 'off', text: 'Unavailable' }} board={board} />);
    const repoGroup = screen.getByRole('region', { name: 'Repository' });
    expect(within(repoGroup).getByText('Unavailable')).toBeInTheDocument();
    expect(screen.getAllByText('Unavailable')).toHaveLength(1);
    expect(screen.getByText('Connected')).toBeInTheDocument();
  });
});
