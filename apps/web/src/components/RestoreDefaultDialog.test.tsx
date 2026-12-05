import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { RestoreDefaultDialog, type RestoreDefaultDialogProps } from './RestoreDefaultDialog';

function setup(over: Partial<RestoreDefaultDialogProps> = {}) {
  const handlers = { onConfirm: vi.fn(), onCancel: vi.fn() };
  render(<RestoreDefaultDialog open state="idle" {...handlers} {...over} />);
  return handlers;
}

describe('RestoreDefaultDialog', () => {
  it('renders nothing when closed', () => {
    setup({ open: false });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows the title, body and both buttons when idle', () => {
    setup();
    expect(screen.getByRole('dialog', { name: 'Restore the default prompt?' })).toBeInTheDocument();
    expect(
      screen.getByText('Your custom prompt is replaced by the built-in one. This applies to new runs.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restore default' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    expect(screen.queryByText(/Could not restore/)).toBeNull();
  });

  it('reports confirm and cancel', async () => {
    const h = setup();
    await userEvent.click(screen.getByRole('button', { name: 'Restore default' }));
    expect(h.onConfirm).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(h.onCancel).toHaveBeenCalledTimes(1);
  });

  it('reads Restoring… and disables Confirm while restoring', async () => {
    const h = setup({ state: 'restoring' });
    const confirm = screen.getByRole('button', { name: 'Restoring…' });
    expect(confirm).toBeDisabled();
    await userEvent.click(confirm);
    expect(h.onConfirm).not.toHaveBeenCalled();
  });

  it('shows the error and keeps Confirm available to try again', async () => {
    const h = setup({ state: 'error' });
    expect(screen.getByText('Could not restore. Nothing was applied.')).toBeInTheDocument();
    expect(screen.getByText('Try again.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Restore default' }));
    expect(h.onConfirm).toHaveBeenCalledTimes(1);
  });
});
