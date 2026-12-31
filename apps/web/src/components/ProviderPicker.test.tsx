import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { providerPickerChoices as options } from '@/mocks';
import { ProviderPicker } from './ProviderPicker';

describe('ProviderPicker', () => {
  it('BR-4: one radio card per runnable provider inside a group named Provider; the radio name is the label only', () => {
    render(<ProviderPicker options={options} value={null} onChange={() => {}} />);
    const group = screen.getByRole('group', { name: 'Provider' });
    const radios = within(group).getAllByRole('radio');
    expect(radios).toHaveLength(5);
    expect(screen.getByRole('radio', { name: 'Claude Code' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'OpenAI Codex' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'OpenCode' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Gemini CLI' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'GitHub Copilot CLI' })).toBeInTheDocument();
    expect(radios.every((r) => !(r as HTMLInputElement).checked)).toBe(true);
  });

  it('picking a card calls onChange with its kind; the picked card is checked', async () => {
    const onChange = vi.fn();
    const { rerender } = render(<ProviderPicker options={options} value={null} onChange={onChange} />);
    await userEvent.click(screen.getByRole('radio', { name: 'OpenCode' }));
    expect(onChange).toHaveBeenCalledWith('opencode');
    rerender(<ProviderPicker options={options} value="opencode" onChange={onChange} />);
    expect(screen.getByRole('radio', { name: 'OpenCode' })).toBeChecked();
  });

  it('renders no logo as an image or title and no provider name of its own', () => {
    const { container } = render(<ProviderPicker options={options} value={null} onChange={() => {}} />);
    expect(container.querySelector('img, title')).toBeNull();
  });

  it('readOnly disables the radios', () => {
    render(<ProviderPicker options={options} value="codex" onChange={() => {}} readOnly />);
    for (const r of screen.getAllByRole('radio')) expect(r).toBeDisabled();
  });

  it('shows the error and ties it to the group', () => {
    render(<ProviderPicker options={options} value={null} onChange={() => {}} error="Pick a provider." />);
    const group = screen.getByRole('group', { name: 'Provider' });
    expect(group).toHaveAccessibleDescription('Pick a provider.');
  });

  it('BR-19: with no option it says no agents are enabled and shows nothing under it', () => {
    const { container } = render(<ProviderPicker options={[]} value={null} onChange={() => {}} />);
    const message = screen.getByText('No agents are enabled for this organization. Ask an organization admin.');
    expect(screen.queryAllByRole('radio')).toHaveLength(0);
    expect(screen.queryByText(/coming soon/i)).toBeNull();
    expect(screen.queryByRole('img')).toBeNull();
    expect(container.children).toHaveLength(1);
    expect(container.firstElementChild).toBe(message);
  });

  it('autoFocus moves focus to the first card', () => {
    render(<ProviderPicker options={options} value={null} onChange={() => {}} autoFocus />);
    expect(screen.getByRole('radio', { name: 'Claude Code' })).toHaveFocus();
  });
});
