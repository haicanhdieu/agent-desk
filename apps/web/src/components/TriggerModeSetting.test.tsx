import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { TriggerModeSetting, type TriggerModeSettingProps } from './TriggerModeSetting';

const base: TriggerModeSettingProps = {
  label: 'Board trigger mode',
  mode: 'polling',
  interval: '10 min',
  modes: ['webhook', 'polling'],
};

describe('TriggerModeSetting', () => {
  it('one available mode shows text and no mode control', () => {
    render(<TriggerModeSetting {...base} modes={['polling']} />);
    expect(screen.queryByRole('radiogroup', { name: 'Board trigger mode' })).toBeNull();
    expect(screen.getByText('Polling')).toBeInTheDocument();
    // The interval control stays while polling.
    expect(screen.getByRole('radiogroup', { name: 'Check every' })).toBeInTheDocument();
  });

  it('both modes show the mode control named per side', () => {
    render(<TriggerModeSetting {...base} />);
    expect(screen.getByRole('radiogroup', { name: 'Board trigger mode' })).toBeInTheDocument();
  });

  it('readOnly shows "Polling · check every 10 min" and no control', () => {
    render(<TriggerModeSetting {...base} readOnly />);
    expect(screen.getByText('Polling · check every 10 min')).toBeInTheDocument();
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('setting_up disables the controls and shows "Setting up the webhook…"', () => {
    render(<TriggerModeSetting {...base} mode="webhook" state="setting_up" />);
    expect(screen.getByText('Setting up the webhook…')).toBeInTheDocument();
    for (const radio of screen.getAllByRole('radio')) expect(radio).toBeDisabled();
  });

  it('BR-9: a healthy side shows its provider tip and a Setup guide link that opens in a new tab', () => {
    render(<TriggerModeSetting {...base} guide={{ tip: 'Allow webhooks.', href: 'https://docs.example.test/x' }} />);
    expect(screen.getByText('Allow webhooks.')).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Setup guide' });
    expect(link).toHaveAttribute('href', 'https://docs.example.test/x');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('BR-9: a provider with a tip and no guide shows the tip and no link', () => {
    render(<TriggerModeSetting {...base} guide={{ tip: 'Allow webhooks.' }} />);
    expect(screen.getByText('Allow webhooks.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Setup guide' })).toBeNull();
  });

  it('BR-9: the tip is not shown twice when a problem line already carries it', () => {
    render(
      <TriggerModeSetting
        {...base}
        lastFailure={{ reason: 'r', fix: 'f', tip: 'Allow webhooks.', href: 'https://docs.example.test/x' }}
        guide={{ tip: 'Allow webhooks.', href: 'https://docs.example.test/x' }}
      />,
    );
    expect(screen.getAllByText('Allow webhooks.', { exact: false })).toHaveLength(1);
    expect(screen.getAllByRole('link', { name: 'Setup guide' })).toHaveLength(1);
  });

  it('setupFailed is role=alert with reason, fix and tip', () => {
    render(
      <TriggerModeSetting
        {...base}
        setupFailed={{
          reason: 'the account cannot add webhooks to this board',
          fix: 'Reconnect, or use Polling.',
          tip: 'Needs admin.',
        }}
      />,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Could not set up the webhook: the account cannot add webhooks to this board.');
    expect(alert).toHaveTextContent('Reconnect, or use Polling.');
    expect(alert).toHaveTextContent('Needs admin.');
  });

  it('Setup guide link has target _blank and rel "noopener noreferrer", hidden without href', () => {
    const failed = { reason: 'x', fix: 'y' };
    const { rerender } = render(
      <TriggerModeSetting {...base} setupFailed={{ ...failed, href: 'https://docs.example.test/hooks' }} />,
    );
    const link = screen.getByRole('link', { name: 'Setup guide' });
    expect(link).toHaveAttribute('href', 'https://docs.example.test/hooks');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    rerender(<TriggerModeSetting {...base} setupFailed={failed} />);
    expect(screen.queryByRole('link', { name: 'Setup guide' })).toBeNull();
  });

  it('tip is rendered as text (markup shown literally)', () => {
    const tip = '<img src=x onerror=alert(1)> and <b>bold</b>';
    const { container } = render(<TriggerModeSetting {...base} lastFailure={{ reason: 'r', fix: 'f', tip }} />);
    expect(screen.getByText(tip, { exact: false })).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
  });

  it('unavailable shows the reason line and links it to the control with aria-describedby', () => {
    render(
      <TriggerModeSetting
        {...base}
        modes={['polling']}
        unavailable={{ reason: 'webhooks are not set up on this deployment', fix: 'Ask your operator.' }}
      />,
    );
    const line = screen.getByText(
      /Webhook is not available for this connection: webhooks are not set up on this deployment\./,
    );
    expect(screen.getByText('Polling').closest('[aria-describedby]')?.getAttribute('aria-describedby')).toContain(
      line.id,
    );
  });

  it('checking shows "Checking the webhook…" and app-level shows its note', () => {
    const { rerender } = render(<TriggerModeSetting {...base} mode="webhook" state="checking" />);
    expect(screen.getByText('Checking the webhook…')).toBeInTheDocument();
    rerender(
      <TriggerModeSetting
        {...base}
        mode="webhook"
        appLevelNote="Delivered by the app; this board needs no webhook of its own."
      />,
    );
    expect(screen.getByText('Delivered by the app; this board needs no webhook of its own.')).toBeInTheDocument();
  });
});

describe('TriggerModeSetting with one offered mode', () => {
  it('still shows the selector when the saved mode is not offered, so polling can be picked', () => {
    const onChange = vi.fn();
    render(<TriggerModeSetting {...base} mode="webhook" modes={['polling']} onChange={onChange} />);
    const group = screen.getByRole('radiogroup', { name: 'Board trigger mode' });
    expect(within(group).getByRole('radio', { name: 'Webhook' })).toBeChecked();
    fireEvent.click(within(group).getByRole('radio', { name: 'Polling' }));
    expect(onChange).toHaveBeenCalledWith({ mode: 'polling', interval: '10 min' });
  });
});
