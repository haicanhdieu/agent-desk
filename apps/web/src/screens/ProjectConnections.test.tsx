import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { projectConnectionItems } from '@/mocks/dto/connections';
import { providerFixtures } from '@/mocks/dto/providers';
import type { PluginKind } from '@/components/ProjectPluginList';
import { ProjectConnections, type ProjectConnectionsProps } from './ProjectConnections';

const props = (over: Partial<ProjectConnectionsProps> = {}): ProjectConnectionsProps => ({
  state: 'ready',
  connections: [projectConnectionItems.githubBoth],
  providers: providerFixtures,
  kinds: new Set<PluginKind>(['repo', 'board', 'agent']),
  onToggleKind: vi.fn(),
  canAdd: true,
  onAdd: vi.fn(),
  canManageAgents: true,
  canManageConnections: true,
  canMapUsers: true,
  onEditAgent: vi.fn(),
  onTestAgent: vi.fn(),
  onSetDefaultAgent: vi.fn(),
  onDeleteAgent: vi.fn(),
  onReconnect: vi.fn(),
  onDisconnect: vi.fn(),
  providerUsersHref: (id: string) => `/people/${id}`,
  onRetry: vi.fn(),
  ...over,
});

const header = () => screen.getByRole('heading', { level: 1, name: 'Connections' }).closest('header')!;

describe('ProjectConnections', () => {
  // #513: Add connector sits in the title row of the page header, not on the row of the description.
  it('#513: Add connector is an action of the page header, and the list head has none', async () => {
    const onAdd = vi.fn();
    render(<ProjectConnections {...props({ onAdd })} />);
    const add = within(header()).getByRole('button', { name: 'Add connector' });
    expect(add.closest('[data-page-header-actions]')).not.toBeNull();
    expect(screen.getAllByRole('button', { name: 'Add connector' })).toHaveLength(1);
    await userEvent.click(add);
    expect(onAdd).toHaveBeenCalledOnce();
  });

  it('#513: no Add connector in the page header while loading, on a load error or when read only', () => {
    const { rerender } = render(<ProjectConnections {...props({ state: 'loading' })} />);
    expect(screen.queryByRole('button', { name: 'Add connector' })).toBeNull();
    rerender(<ProjectConnections {...props({ state: 'error' })} />);
    expect(screen.queryByRole('button', { name: 'Add connector' })).toBeNull();
    rerender(<ProjectConnections {...props({ canAdd: false })} />);
    expect(screen.queryByRole('button', { name: 'Add connector' })).toBeNull();
  });
});
