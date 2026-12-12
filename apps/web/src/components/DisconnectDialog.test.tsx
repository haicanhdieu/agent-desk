import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { DisconnectDialog, type DisconnectDialogProps } from './DisconnectDialog';

const props = (over: Partial<DisconnectDialogProps> = {}): DisconnectDialogProps => ({
  open: true,
  mode: 'disconnect',
  provider: 'GitHub',
  serves: { code: true, board: true },
  webhookNote: false,
  busy: false,
  onConfirm: vi.fn(),
  onCancel: vi.fn(),
  ...over,
});

const WEBHOOK_NOTE =
  "Agent Desk cannot remove old webhooks at the provider. Delete the old webhook in the provider's settings.";

describe('DisconnectDialog', () => {
  it.each([
    [{ code: true, board: true }, "It serves this project's repository and board. Both will be cleared."],
    [{ code: true, board: false }, "It serves this project's repository. It will be cleared."],
    [{ code: false, board: true }, "It serves this project's board. It will be cleared."],
    [{ code: false, board: false }, "It is not used by this project's repository or board."],
  ])('names what a connection serving %j clears', (serves, body) => {
    render(<DisconnectDialog {...props({ serves })} />);
    expect(screen.getByRole('dialog', { name: 'Disconnect GitHub?' })).toBeInTheDocument();
    expect(screen.getByText(body)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeEnabled();
  });

  it('shows the webhook note only when a cleared section is in webhook mode', () => {
    const { rerender } = render(<DisconnectDialog {...props({ webhookNote: true })} />);
    expect(screen.getByText(WEBHOOK_NOTE)).toBeInTheDocument();
    rerender(<DisconnectDialog {...props({ webhookNote: false })} />);
    expect(screen.queryByText(WEBHOOK_NOTE)).toBeNull();
  });

  describe('managed webhook notes', () => {
    const REMOVES =
      'Agent Desk also removes its webhook from Acme Board. If Acme Board cannot be reached, delete it there.';
    const STAYS = 'The webhook stays at Acme Board. Remove it with Configure webhook on Connections.';

    it('disconnect names the removal for a managed provider and not for a manual one', () => {
      const { rerender } = render(<DisconnectDialog {...props({ provider: 'Acme Board', managedWebhook: true })} />);
      expect(screen.getByText(REMOVES)).toBeInTheDocument();
      expect(screen.queryByText(STAYS)).toBeNull();
      rerender(<DisconnectDialog {...props({ provider: 'Acme Board' })} />);
      expect(screen.queryByText(REMOVES)).toBeNull();
    });

    it('clear says the webhook stays, only with a managed webhook', () => {
      const clear = { mode: 'clear', side: 'board', variant: 'clear', provider: 'Acme Board' } as const;
      const { rerender } = render(<DisconnectDialog {...props({ ...clear, managedWebhook: true })} />);
      expect(screen.getByText(STAYS)).toBeInTheDocument();
      expect(screen.queryByText(REMOVES)).toBeNull();
      rerender(<DisconnectDialog {...props(clear)} />);
      expect(screen.queryByText(STAYS)).toBeNull();
    });

    it('shows no checking or failed state for a managed provider and keeps Disconnect on', () => {
      render(<DisconnectDialog {...props({ managedWebhook: true, webhookCheck: 'checking' })} />);
      expect(screen.queryByText('Checking whether this connection uses a webhook…')).toBeNull();
      expect(screen.getByRole('button', { name: 'Disconnect' })).toBeEnabled();
    });
  });

  it('Clear the repository: its own title, body and button; the connection stays', () => {
    render(<DisconnectDialog {...props({ mode: 'clear', side: 'code' })} />);
    expect(screen.getByRole('dialog', { name: 'Clear the repository?' })).toBeInTheDocument();
    expect(screen.getByText('The connection stays on Connections.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear' })).toBeInTheDocument();
  });

  it('Clear the board', () => {
    render(<DisconnectDialog {...props({ mode: 'clear', side: 'board' })} />);
    expect(screen.getByRole('dialog', { name: 'Clear the board?' })).toBeInTheDocument();
  });

  it('confirms and cancels', async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<DisconnectDialog {...props({ onConfirm, onCancel })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    expect(onConfirm).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('while busy: both buttons are disabled and the confirm one is busy', () => {
    render(<DisconnectDialog {...props({ busy: true })} />);
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    const busy = screen.getByRole('button', { name: 'Disconnecting…' });
    expect(busy).toBeDisabled();
    expect(busy).toHaveAttribute('aria-busy', 'true');
  });

  it('BR-20: a refusal keeps the dialog open with the runs-in-progress Banner and enabled buttons', async () => {
    const onConfirm = vi.fn();
    render(
      <DisconnectDialog {...props({ onConfirm, refusal: { runsInProgress: 3, runsHref: '/o/harbor/p/api/runs' } })} />,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(
      '3 runs are still in progress. Wait for them to finish or stop them, then try again.',
    );
    expect(screen.getByRole('link', { name: 'View runs in progress' })).toHaveAttribute('href', '/o/harbor/p/api/runs');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it('BR-32: while the webhook check runs, Disconnect is disabled and the dialog says so', () => {
    render(<DisconnectDialog {...props({ webhookCheck: 'checking' })} />);
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeDisabled();
    expect(screen.getByText('Checking whether this connection uses a webhook…')).toBeInTheDocument();
  });

  it('BR-32: when the webhook check fails, Disconnect stays disabled and an error is shown', () => {
    render(<DisconnectDialog {...props({ webhookCheck: 'failed' })} />);
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Agent Desk could not check whether this connection uses a webhook. Close this and try again.',
    );
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
  });

  it('renders nothing when closed', () => {
    render(<DisconnectDialog {...props({ open: false })} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
