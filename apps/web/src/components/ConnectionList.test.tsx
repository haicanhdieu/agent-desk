import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { projectConnectionItems } from '@/mocks/dto/connections';
import { providerFixtures } from '@/mocks/dto/providers';
import { ConnectionList, type ConnectionListProps } from './ConnectionList';

const { githubBoth, githubNeedsReconnect, trelloUnavailable } = projectConnectionItems;

const props = (over: Partial<ConnectionListProps> = {}): ConnectionListProps => ({
  state: 'ready',
  connections: [githubBoth, githubNeedsReconnect],
  providers: providerFixtures,
  canManage: true,
  canMapUsers: true,
  onAdd: vi.fn(),
  onReconnect: vi.fn(),
  onDisconnect: vi.fn(),
  providerUsersHref: (id: string) => `/people/${id}`,
  onRetry: vi.fn(),
  ...over,
});

describe('ConnectionList', () => {
  it('shows Add connection on the description row when ready and allowed', async () => {
    const onAdd = vi.fn();
    render(<ConnectionList {...props({ onAdd })} />);
    const description = screen.getByText(/Plugins this project is connected to\./);
    const button = within(description.parentElement as HTMLElement).getByRole('button', { name: 'Add connection' });
    await userEvent.click(button);
    expect(onAdd).toHaveBeenCalledOnce();
    expect(screen.getAllByRole('listitem', { name: /connection$/ })).toHaveLength(2);
  });

  it('hides Add connection while loading, on a load error and when read only', () => {
    const { rerender } = render(<ConnectionList {...props({ state: 'loading' })} />);
    expect(screen.queryByRole('button', { name: 'Add connection' })).toBeNull();
    rerender(<ConnectionList {...props({ state: 'error' })} />);
    expect(screen.queryByRole('button', { name: 'Add connection' })).toBeNull();
    rerender(<ConnectionList {...props({ canManage: false })} />);
    expect(screen.queryByRole('button', { name: 'Add connection' })).toBeNull();
    expect(screen.getAllByRole('listitem', { name: /connection$/ })).toHaveLength(2);
  });

  it('empty state keeps its title and the new body, with Add for an admin only', () => {
    const { rerender } = render(<ConnectionList {...props({ connections: [] })} />);
    expect(screen.getByRole('heading', { level: 2, name: 'No plugins connected yet' })).toBeInTheDocument();
    expect(screen.getByText("Add a connection. Then pick this project's repository and board.")).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Add connection' }).length).toBeGreaterThan(0);
    rerender(<ConnectionList {...props({ connections: [], canManage: false })} />);
    expect(screen.getByRole('heading', { level: 2, name: 'No plugins connected yet' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add connection' })).toBeNull();
  });

  it('error state shows Retry and calls onRetry', async () => {
    const onRetry = vi.fn();
    render(<ConnectionList {...props({ state: 'error', onRetry, requestId: 'req_01JD7Q3M8V2K' })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Request ID: req_01JD7Q3M8V2K');
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('shows a busy loading state', () => {
    render(<ConnectionList {...props({ state: 'loading' })} />);
    expect(screen.getByRole('status', { name: 'Loading connections' })).toHaveAttribute('aria-busy', 'true');
  });

  it('rows show the plugin logo, initials when the plugin is gone', () => {
    const installed = providerFixtures.filter((p) => p.id !== 'trello');
    render(<ConnectionList {...props({ connections: [githubBoth, trelloUnavailable], providers: installed })} />);
    const github = screen.getByRole('listitem', { name: 'GitHub connection' });
    expect(github.querySelector('.tile svg path')).not.toBeNull();
    const trello = screen.getByRole('listitem', { name: 'Trello connection' });
    expect(trello.querySelector('.tile svg')).toBeNull();
    expect(within(trello).getByText('TR')).toBeInTheDocument();
  });

  it('opens the row menu of the connection it is told to and follows Provider users through navigate', async () => {
    const navigate = vi.fn();
    render(<ConnectionList {...props({ connections: [githubBoth], openMenuConnectionId: githubBoth.id, navigate })} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Provider users' }));
    expect(navigate).toHaveBeenCalledWith(`/people/${githubBoth.id}`);
  });

  it('a row Reconnect passes the connection id', async () => {
    const onReconnect = vi.fn();
    render(<ConnectionList {...props({ connections: [githubNeedsReconnect], onReconnect })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(onReconnect).toHaveBeenCalledWith(githubNeedsReconnect.id);
  });
});
