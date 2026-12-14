import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { providerFixtures } from '@/mocks/dto/providers';
import { ConnectorPicker } from './ConnectorPicker';

const providers = providerFixtures.slice(0, 3);

describe('ConnectorPicker', () => {
  it('renders one choice per provider with name, mark and capability chips', () => {
    render(<ConnectorPicker providers={providers} value="" onChange={vi.fn()} />);
    const radios = screen.getAllByRole('radio');
    expect(radios).toHaveLength(providers.length);
    for (const p of providers) {
      const radio = screen.getByRole('radio', { name: new RegExp(p.displayName) });
      const card = radio.closest('label') as HTMLElement;
      expect(card).not.toBeNull();
      expect(within(card).getByText(p.displayName)).toBeInTheDocument();
      expect(card.querySelector('.tile svg path')).not.toBeNull();
      expect(screen.getByRole('list', { name: `Capabilities of ${p.displayName}` })).toBeInTheDocument();
    }
  });

  it('calls onPick on selection with no Continue', async () => {
    const onChange = vi.fn();
    render(<ConnectorPicker providers={providers} value="" onChange={onChange} />);
    expect(screen.queryByRole('button', { name: /continue/i })).toBeNull();
    await userEvent.click(screen.getByRole('radio', { name: /Jira/ }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith('jira');
  });

  it('marks the chosen provider', () => {
    render(<ConnectorPicker providers={providers} value="jira" onChange={vi.fn()} />);
    expect(screen.getByRole('radio', { name: /Jira/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: /GitHub/ })).not.toBeChecked();
  });

  it('shows the none-installed message for an empty list', () => {
    render(<ConnectorPicker providers={[]} value="" onChange={vi.fn()} />);
    expect(screen.getByText('No plugins are available to connect.')).toBeInTheDocument();
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('legend is "Connection" with the helper line', () => {
    render(<ConnectorPicker providers={providers} value="" onChange={vi.fn()} />);
    expect(screen.getByRole('group', { name: 'Connection' })).toBeInTheDocument();
    expect(screen.getByText('Pick what to connect to this project.')).toBeInTheDocument();
  });
});
