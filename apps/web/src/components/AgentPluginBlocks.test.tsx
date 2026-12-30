import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AgentPluginBlocks } from './AgentPluginBlocks';

const claude = {
  kind: 'claude',
  label: 'Claude Code (default)',
  paths: ['.claude/settings.json'],
  plugins: [{ id: 'superpowers@official', state: 'will_install' as const }],
  tested: { text: 'Tested today 14:22: passed' },
};
const codex = { kind: 'codex', label: 'Codex', paths: [], plugins: [] };
const block = (name: string) => within(screen.getByRole('group', { name }));

describe('AgentPluginBlocks', () => {
  it('draws one group per agent with its files, plugins and tested line', () => {
    render(<AgentPluginBlocks blocks={[claude, { ...codex, tested: { text: 'Not tested on this runner' } }]} />);
    expect(block('Claude Code (default)').getByText('.claude/settings.json')).toBeInTheDocument();
    expect(block('Claude Code (default)').getByTitle('superpowers@official')).toBeInTheDocument();
    expect(block('Claude Code (default)').getByText('Tested today 14:22: passed')).toBeInTheDocument();
    expect(block('Codex').getByText('Not tested on this runner')).toBeInTheDocument();
    expect(block('Codex').queryByTitle('superpowers@official')).not.toBeInTheDocument();
  });

  it('warns that runs install none and names the file to add, or says only No plugins', () => {
    const { rerender } = render(
      <AgentPluginBlocks blocks={[{ ...codex, noConfig: { warn: true, addPath: '.codex/config.toml' } }]} />,
    );
    expect(block('Codex').getByText('No plugin config. Runs install none.')).toBeInTheDocument();
    expect(block('Codex').getByText('.codex/config.toml')).toBeInTheDocument();
    rerender(<AgentPluginBlocks blocks={[{ ...codex, noConfig: { warn: false, addPath: '.codex/config.toml' } }]} />);
    expect(block('Codex').getByText('No plugins')).toBeInTheDocument();
    expect(block('Codex').queryByText(/Runs install none/)).not.toBeInTheDocument();
  });

  it('shows a read error without claiming the repo enables none, next to what could be read', () => {
    const error = 'Could not read .codex/config.toml from the repository.';
    const { rerender } = render(<AgentPluginBlocks blocks={[{ ...codex, error }]} />);
    expect(block('Codex').getByText(error)).toBeInTheDocument();
    expect(screen.queryByText(/enables no plugins/)).not.toBeInTheDocument();
    rerender(<AgentPluginBlocks blocks={[{ ...codex, error, plugins: claude.plugins }]} />);
    expect(block('Codex').getByText(error)).toBeInTheDocument();
    expect(block('Codex').getByTitle('superpowers@official')).toBeInTheDocument();
  });

  it('says where the rows came from and shows loading', () => {
    render(
      <AgentPluginBlocks
        blocks={[
          { ...codex, fromTest: true, plugins: [{ id: 'a@s', state: 'installed' }] },
          { ...claude, plugins: [], loading: true },
        ]}
      />,
    );
    expect(block('Codex').getByText('From the last test')).toBeInTheDocument();
    expect(block('Claude Code (default)').getByText('Loading plugins')).toBeInTheDocument();
  });
});
