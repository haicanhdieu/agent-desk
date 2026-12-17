import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { agentPluginDtos } from '@/mocks/dto/plugins';
import { providerFixtures } from '@/mocks/dto/providers';
import { ProjectPluginPicker, type ProjectPluginPickerProps } from './ProjectPluginPicker';

const connectors = ['github', 'jira'].flatMap((id) => providerFixtures.filter((p) => p.id === id));

function setup(props: Partial<ProjectPluginPickerProps> = {}) {
  const onChange = vi.fn();
  const onRetry = vi.fn();
  render(
    <ProjectPluginPicker
      state="ready"
      agents={agentPluginDtos}
      connectors={connectors}
      canAddAgent
      canAddConnector
      onChange={onChange}
      onRetry={onRetry}
      {...props}
    />,
  );
  return { onChange, onRetry };
}

describe('ProjectPluginPicker', () => {
  it('shows one radio card per plugin in a Connector group, each with its name', () => {
    setup();
    expect(screen.getByRole('group', { name: 'Connector' })).toBeInTheDocument();
    expect(screen.getAllByRole('radio')).toHaveLength(agentPluginDtos.length + connectors.length);
    expect(screen.getByText(agentPluginDtos[0]!.displayName)).toBeInTheDocument();
    expect(screen.getByText(connectors[0]!.displayName)).toBeInTheDocument();
    expect(screen.getAllByText('Agent').length).toBeGreaterThan(0);
  });

  it('shows the Agent kind chip in the same default tone as the Repository and Board chips', () => {
    setup();
    const agentChip = screen.getAllByText('Agent')[0]!.closest('.lbl');
    const repoChip = screen.getAllByText('Repository')[0]!.closest('.lbl');
    expect(agentChip).not.toHaveClass('idle');
    expect(repoChip).not.toHaveClass('idle');
  });

  it('centers every radio against its logo and name', () => {
    setup();
    for (const radio of screen.getAllByRole('radio')) {
      expect(radio.closest('.radio-card')).toHaveClass('rc-centered');
    }
  });

  it('reports the plugin picked with its kind', async () => {
    const { onChange } = setup();
    await userEvent.click(screen.getAllByRole('radio')[0]!);
    expect(onChange).toHaveBeenCalledWith({ kind: 'agent', id: agentPluginDtos[0]!.id });
  });

  it('leaves out agent plugins without agent:update', () => {
    setup({ canAddAgent: false });
    expect(screen.getAllByRole('radio')).toHaveLength(connectors.length);
  });

  it('offers no connector that has neither a repository nor a board capability (a login plugin, BR-10)', () => {
    const login = {
      ...connectors[0]!,
      id: 'google',
      displayName: 'Google sign-in',
      capabilities: { code: false, board: false, directory: true },
    };
    setup({ connectors: [...connectors, login] });
    expect(screen.getAllByRole('radio')).toHaveLength(agentPluginDtos.length + connectors.length);
    expect(screen.queryByText('Google sign-in')).toBeNull();
  });

  it('shows the none-available copy when only a login plugin is enabled', () => {
    const login = { ...connectors[0]!, capabilities: { code: false, board: false, directory: true } };
    setup({ agents: [], connectors: [login] });
    expect(screen.getByText('No plugins are available to connect.')).toBeInTheDocument();
  });

  it('shows the none-available copy when nothing is enabled', () => {
    setup({ agents: [], connectors: [] });
    expect(screen.getByText('No plugins are available to connect.')).toBeInTheDocument();
  });

  it('shows the failed copy with Retry', async () => {
    const { onRetry } = setup({ state: 'error' });
    expect(screen.getByText('The plugins could not be loaded.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('shows a loading status while loading', () => {
    setup({ state: 'loading' });
    expect(screen.getByRole('status', { name: 'Loading plugins' })).toHaveAttribute('aria-busy', 'true');
  });
});
