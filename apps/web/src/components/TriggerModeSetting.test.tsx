import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { TriggerModeSetting, type TriggerModeSettingProps } from './TriggerModeSetting';

const openTip = (name = 'About trigger modes') => userEvent.click(screen.getByRole('button', { name }));

const base: TriggerModeSettingProps = {
  label: 'Board trigger mode',
  mode: 'polling',
  interval: '10 min',
  modes: ['webhook', 'polling'],
};

describe('TriggerModeSetting', () => {
  it('BR-8: one offered mode still shows the mode control, with the interval control while polling', () => {
    render(<TriggerModeSetting {...base} modes={['polling']} />);
    const group = screen.getByRole('radiogroup', { name: 'Board trigger mode' });
    expect(within(group).getByRole('radio', { name: 'Polling' })).toBeChecked();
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

  it('setting_up keeps the (i) usable, so an open tip and its link stay reachable', () => {
    render(<TriggerModeSetting {...base} mode="webhook" state="setting_up" />);
    expect(screen.getByRole('button', { name: 'About trigger modes' })).toBeEnabled();
  });

  it('the help, hint and tip show only inside the (i), not as lines under the control', async () => {
    render(<TriggerModeSetting {...base} help="Help text." shared guide={{ tip: 'Allow webhooks.' }} />);
    for (const text of ['Help text.', /share this connection/, 'Allow webhooks.'])
      expect(screen.queryByText(text)).toBeNull();
    await userEvent.hover(screen.getByRole('button', { name: 'About trigger modes' }));
    const card = screen.getByRole('status', { name: 'About trigger modes' });
    expect(card).toHaveTextContent('Help text.');
    expect(card).toHaveTextContent('Repository and board share this connection');
    expect(card).toHaveTextContent('Allow webhooks.');
  });

  it('BR-9: a healthy side shows its provider tip and a Setup guide link that opens in a new tab', async () => {
    render(<TriggerModeSetting {...base} guide={{ tip: 'Allow webhooks.', href: 'https://docs.example.test/x' }} />);
    await openTip();
    expect(screen.getByText('Allow webhooks.')).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Setup guide' });
    expect(link).toHaveAttribute('href', 'https://docs.example.test/x');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('BR-9: a provider with a tip and no guide shows the tip and no link', async () => {
    render(<TriggerModeSetting {...base} guide={{ tip: 'Allow webhooks.' }} />);
    await openTip();
    expect(screen.getByText('Allow webhooks.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Setup guide' })).toBeNull();
  });

  it('BR-9: the tip is not shown twice when a problem line already carries it', async () => {
    render(
      <TriggerModeSetting
        {...base}
        unavailable={{ reason: 'r', fix: 'f', tip: 'Allow webhooks.', href: 'https://docs.example.test/x' }}
        guide={{ tip: 'Allow webhooks.', href: 'https://docs.example.test/x' }}
      />,
    );
    await openTip();
    expect(screen.getAllByText('Allow webhooks.', { exact: false })).toHaveLength(1);
    expect(screen.getAllByRole('link', { name: 'Setup guide' })).toHaveLength(1);
  });

  it('Setup guide link has target _blank and rel "noopener noreferrer", hidden without href', () => {
    const problem = { reason: 'x', fix: 'y' };
    const { rerender } = render(
      <TriggerModeSetting {...base} unavailable={{ ...problem, href: 'https://docs.example.test/hooks' }} />,
    );
    const link = screen.getByRole('link', { name: 'Setup guide' });
    expect(link).toHaveAttribute('href', 'https://docs.example.test/hooks');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    rerender(<TriggerModeSetting {...base} unavailable={problem} />);
    expect(screen.queryByRole('link', { name: 'Setup guide' })).toBeNull();
  });

  it('tip is rendered as text (markup shown literally)', () => {
    const tip = '<img src=x onerror=alert(1)> and <b>bold</b>';
    const { container } = render(<TriggerModeSetting {...base} unavailable={{ reason: 'r', fix: 'f', tip }} />);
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
});

describe('TriggerModeSetting webhook readiness', () => {
  const notReady = { ready: false, reason: 'not_configured' } as const;
  const group = () => screen.getByRole('radiogroup', { name: 'Board trigger mode' });

  it('BR-8: not ready disables Webhook (aria-disabled, described by the tip), keeps Polling pickable, and shows the (i)', async () => {
    const onChange = vi.fn();
    render(<TriggerModeSetting {...base} webhookReady={notReady} onChange={onChange} />);
    const webhook = within(group()).getByRole('radio', { name: 'Webhook' });
    expect(webhook).toHaveAttribute('aria-disabled', 'true');
    expect(webhook).toHaveAccessibleDescription(
      "Webhook is not ready. Configure it from the connection's menu on the Connections page: Configure webhook.",
    );
    await userEvent.click(webhook);
    expect(onChange).not.toHaveBeenCalled();
    expect(within(group()).getByRole('radio', { name: 'Polling' })).not.toHaveAttribute('aria-disabled');
    expect(screen.getByRole('button', { name: 'Why is Webhook off?' })).toBeInTheDocument();
  });

  it('BR-9: the (i) tip names the deployment when webhooks are not set up there', async () => {
    render(<TriggerModeSetting {...base} webhookReady={{ ready: false, reason: 'deployment_not_ready' }} />);
    await userEvent.click(screen.getByRole('button', { name: 'Why is Webhook off?' }));
    expect(await screen.findByRole('status', { name: 'Why is Webhook off?' })).toHaveTextContent(
      'Webhooks are not set up on this deployment. Ask your operator, or use Polling.',
    );
  });

  it('not ready: one (i) holds the reason and the mode help together', async () => {
    render(<TriggerModeSetting {...base} webhookReady={notReady} help="Help text." />);
    expect(screen.queryByRole('button', { name: 'About trigger modes' })).toBeNull();
    await openTip('Why is Webhook off?');
    const card = screen.getByRole('status', { name: 'Why is Webhook off?' });
    expect(card).toHaveTextContent('Webhook is not ready.');
    expect(card).toHaveTextContent('Help text.');
  });

  it('BR-11: ready enables both options and the (i) does not ask why Webhook is off', () => {
    render(<TriggerModeSetting {...base} webhookReady={{ ready: true, reason: null }} />);
    for (const radio of within(group()).getAllByRole('radio')) expect(radio).not.toHaveAttribute('aria-disabled');
    expect(screen.queryByRole('button', { name: 'Why is Webhook off?' })).toBeNull();
  });

  it('BR-10: saved as Webhook but not ready still shows the switcher, and Polling can be picked', async () => {
    const onChange = vi.fn();
    render(<TriggerModeSetting {...base} mode="webhook" webhookReady={notReady} onChange={onChange} />);
    expect(within(group()).getByRole('radio', { name: 'Webhook' })).toBeChecked();
    await userEvent.click(within(group()).getByRole('radio', { name: 'Polling' }));
    expect(onChange).toHaveBeenCalledWith({ mode: 'polling', interval: '10 min' });
  });

  it('BR-13: a shared connection says the change applies to both sides', async () => {
    const { rerender } = render(<TriggerModeSetting {...base} shared />);
    await openTip();
    expect(
      screen.getByText('Repository and board share this connection, so the change applies to both.'),
    ).toBeInTheDocument();
    rerender(<TriggerModeSetting {...base} />);
    expect(screen.queryByText(/share this connection/)).toBeNull();
  });

  it('BR-23: a reader without the permission sees text and the not-ready state, and no control', () => {
    render(<TriggerModeSetting {...base} readOnly webhookReady={notReady} />);
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(screen.getByText('Webhook is not ready.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Why is Webhook off?' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'About trigger modes' })).toBeNull();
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
