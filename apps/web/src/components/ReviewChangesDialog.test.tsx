import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ReviewChangesDialog, type ReviewChange } from './ReviewChangesDialog';

const before = { cpu: { guaranteed: 2000, maximum: 4000 }, memory: { guaranteed: 4096, maximum: 8192 } };
const changes: ReviewChange[] = [
  {
    id: 'a',
    name: 'Org A',
    before,
    after: { cpu: { guaranteed: 4000, maximum: 4000 }, memory: before.memory },
  },
];

function Harness({ onConfirm = vi.fn(), error }: { onConfirm?: () => void; error?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Review changes</button>
      {open && (
        <ReviewChangesDialog
          changes={changes}
          budget={{ used: '4 CPU · 4 GB', total: '16 CPU · 64 GB', error }}
          onConfirm={onConfirm}
          onCancel={() => setOpen(false)}
        />
      )}
    </>
  );
}

describe('ReviewChangesDialog', () => {
  it('lists only the changed rows and values with before and after', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Review changes' }));
    const dialog = screen.getByRole('dialog', { name: 'Review changes' });
    expect(within(dialog).getByText('Org A')).toBeInTheDocument();
    expect(within(dialog).getByText('Guaranteed CPU: 2 → 4 cores')).toBeInTheDocument();
    expect(within(dialog).queryByText(/Maximum CPU/)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/Memory/)).not.toBeInTheDocument();
  });

  it('shows the budget footer', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Review changes' }));
    expect(screen.getByText('Budget: 4 CPU · 4 GB of 16 CPU · 64 GB guaranteed')).toBeInTheDocument();
  });

  it('confirms with Save all', async () => {
    const onConfirm = vi.fn();
    render(<Harness onConfirm={onConfirm} />);
    await userEvent.click(screen.getByRole('button', { name: 'Review changes' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save all' }));
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it('blocks Save all and shows the error when the budget check fails', async () => {
    const onConfirm = vi.fn();
    render(<Harness onConfirm={onConfirm} error="Guarantees add up to more than the platform capacity" />);
    await userEvent.click(screen.getByRole('button', { name: 'Review changes' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Guarantees add up to more than the platform capacity');
    expect(screen.getByRole('button', { name: 'Save all' })).toBeDisabled();
  });

  it('returns focus to "Review changes" on Cancel', async () => {
    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'Review changes' });
    await userEvent.click(opener);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(opener).toHaveFocus();
  });

  it('cancels on Escape', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Review changes' }));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
