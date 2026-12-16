import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { PluginSettingView } from '../mocks/pluginFixtures';
import { PluginManagement } from './PluginManagement';

const agent: PluginSettingView = {
  id: 'claude',
  kinds: ['agent'],
  displayName: 'Claude',
  logo: 'claude',
  enabled: true,
  explicit: false,
};
const board: PluginSettingView = {
  id: 'jira',
  kinds: ['board'],
  displayName: 'Jira',
  logo: 'jira',
  enabled: true,
  explicit: false,
};

describe('PluginManagement kind filter', () => {
  it('a selected kind with no rows left stops filtering', async () => {
    const user = userEvent.setup();
    const props = { scope: 'platform' as const, onToggle: vi.fn() };
    const { rerender } = render(<PluginManagement {...props} rows={[agent, board]} />);
    await user.click(screen.getByRole('button', { name: 'board', pressed: false }));
    expect(screen.queryByText('Claude')).toBeNull();
    rerender(<PluginManagement {...props} rows={[agent]} />);
    expect(screen.queryByRole('button', { name: 'board' })).toBeNull();
    expect(screen.getByText('Claude')).toBeInTheDocument();
  });
});
