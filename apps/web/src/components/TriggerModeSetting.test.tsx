import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { TriggerModeSetting, type TriggerModeSettingProps } from './TriggerModeSetting';

const base: TriggerModeSettingProps = {
  mode: 'polling',
  interval: '10 min',
  modes: ['webhook', 'polling'],
  provider: 'Jira',
};
const group = () => screen.getByRole('group', { name: 'Trigger mode' });
const webhook = () => within(group()).getByRole('radio', { name: /^Webhook/ });
const polling = () => within(group()).getByRole('radio', { name: /^Polling/ });
const trigger = () => within(group()).getByRole('button', { name: /^Trigger mode/ });
const open = () => userEvent.click(trigger());

describe('TriggerModeSetting', () => {
  it('BR-8: one offered mode still shows the mode control, with the interval control while polling', () => {
    render(<TriggerModeSetting {...base} modes={['polling']} />);
    expect(trigger()).toHaveTextContent('Polling');
    expect(screen.getByRole('combobox', { name: 'Check every' })).toHaveValue('10 min');
  });

  it('offers No automatic trigger with its helper text, and no interval while picked', async () => {
    const onChange = vi.fn();
    const modes: TriggerModeSettingProps['modes'] = ['webhook', 'polling', 'none'];
    const { rerender } = render(<TriggerModeSetting {...base} modes={modes} onChange={onChange} />);
    await open();
    const none = within(group()).getByRole('radio', { name: 'No automatic trigger' });
    expect(none).toHaveAccessibleDescription(
      'Disable automatic webhook and polling triggers. Runs can still be started by scheduled spawners.',
    );
    await userEvent.click(none);
    expect(onChange).toHaveBeenCalledWith({ mode: 'none', interval: '10 min' });
    rerender(<TriggerModeSetting {...base} modes={modes} mode="none" />);
    expect(screen.queryByRole('combobox', { name: 'Check every' })).toBeNull();
  });

  it('readOnly shows "No automatic trigger"', () => {
    render(<TriggerModeSetting {...base} mode="none" readOnly />);
    expect(screen.getByText('No automatic trigger')).toBeInTheDocument();
  });

  it('picking an interval reports it with the mode', async () => {
    const onChange = vi.fn();
    render(<TriggerModeSetting {...base} onChange={onChange} />);
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Check every' }), '30 min');
    expect(onChange).toHaveBeenCalledWith({ mode: 'polling', interval: '30 min' });
  });

  it('readOnly shows "Polling · check every 10 min" and no control', () => {
    render(<TriggerModeSetting {...base} readOnly />);
    expect(screen.getByText('Polling · check every 10 min')).toBeInTheDocument();
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('setting_up disables the controls', () => {
    render(<TriggerModeSetting {...base} state="setting_up" />);
    expect(trigger()).toBeDisabled();
    expect(screen.getByRole('combobox', { name: 'Check every' })).toBeDisabled();
  });

  it('BR-9: a side shows its provider tip and a Setup guide link that opens in a new tab', () => {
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
    expect(group()).toHaveAccessibleDescription(
      expect.stringContaining(
        'Webhook is not available for this connection: webhooks are not set up on this deployment.',
      ),
    );
  });
});

describe('TriggerModeSetting webhook readiness', () => {
  const notReady = { ready: false, reason: 'not_configured' } as const;

  it('BR-8: not ready disables Webhook, keeps Polling pickable, and says why', async () => {
    const onChange = vi.fn();
    render(<TriggerModeSetting {...base} webhookReady={notReady} onChange={onChange} />);
    await open();
    expect(webhook()).toBeDisabled();
    expect(polling()).toBeEnabled();
    await userEvent.click(webhook());
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByText(/Not set up for Jira yet\./)).toBeInTheDocument();
  });

  it('BR-9: names the deployment when webhooks are not set up there', () => {
    render(<TriggerModeSetting {...base} webhookReady={{ ready: false, reason: 'deployment_not_ready' }} />);
    expect(
      screen.getByText('Webhooks are not set up on this deployment. Ask your operator, or use Polling.'),
    ).toBeInTheDocument();
  });

  it('BR-11: ready enables both options', async () => {
    render(<TriggerModeSetting {...base} webhookReady={{ ready: true, reason: null }} />);
    await open();
    expect(webhook()).toBeEnabled();
    expect(polling()).toBeEnabled();
  });

  it('BR-10: saved as Webhook but not ready still shows both, and Polling can be picked', async () => {
    const onChange = vi.fn();
    render(<TriggerModeSetting {...base} mode="webhook" webhookReady={notReady} onChange={onChange} />);
    await open();
    expect(webhook()).toBeChecked();
    await userEvent.click(polling());
    expect(onChange).toHaveBeenCalledWith({ mode: 'polling', interval: '10 min' });
  });

  it('BR-23: a reader without the permission sees text and the not-ready state, and no control', () => {
    render(<TriggerModeSetting {...base} readOnly webhookReady={notReady} />);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.getByText('Webhook is not ready.')).toBeInTheDocument();
  });
});

describe('TriggerModeSetting with no automatic trigger', () => {
  const note = 'A /reply on the ticket is ignored here. Answer a waiting run in its terminal.';

  it('#772: says a waiting run is not answered from the ticket, only while that mode is picked', () => {
    const { rerender } = render(<TriggerModeSetting {...base} mode="none" />);
    expect(screen.getByText(note)).toBeInTheDocument();
    rerender(<TriggerModeSetting {...base} mode="polling" />);
    expect(screen.queryByText(note)).toBeNull();
  });
});

describe('TriggerModeSetting with one offered mode', () => {
  it('still shows the selector when the saved mode is not offered, so polling can be picked', async () => {
    const onChange = vi.fn();
    render(<TriggerModeSetting {...base} mode="webhook" modes={['polling']} onChange={onChange} />);
    await open();
    expect(webhook()).toBeChecked();
    fireEvent.click(polling());
    expect(onChange).toHaveBeenCalledWith({ mode: 'polling', interval: '10 min' });
  });
});

describe('TriggerModeSetting as a dropdown', () => {
  it('#729: closed it shows only the picked mode; opening it lists the modes, and a pick closes it', async () => {
    const onChange = vi.fn();
    render(<TriggerModeSetting {...base} onChange={onChange} />);
    const trigger = within(group()).getByRole('button', { name: /^Trigger mode/ });
    expect(trigger).toHaveTextContent('Polling');
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByText('Webhook')).toBeNull();
    await userEvent.click(trigger);
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    await userEvent.click(webhook());
    expect(onChange).toHaveBeenCalledWith({ mode: 'webhook', interval: '10 min' });
    expect(screen.queryByRole('radio')).toBeNull();
  });
});
