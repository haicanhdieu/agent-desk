import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { boardPane, notSetUp, repositoryPane } from '@/mocks/repositoryBoard';
import { SideEditPane } from './SideEditPane';

describe('SideEditPane', () => {
  it('takes the focus when it opens', () => {
    render(<SideEditPane {...boardPane()} />);
    expect(screen.getByRole('complementary', { name: 'Edit board' })).toHaveFocus();
  });

  it('closes on Escape', async () => {
    const onClose = vi.fn();
    render(<SideEditPane {...boardPane({ onClose })} />);
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps its Escape from a dialog that closing opens', async () => {
    // "Discard changes?" mounts while the key is still being dispatched: that same Escape must not close it again.
    const dialogEscape = vi.fn();
    const onClose = () => document.addEventListener('keydown', dialogEscape, { once: true });
    render(<SideEditPane {...boardPane({ onClose })} />);
    await userEvent.keyboard('{Escape}');
    expect(dialogEscape).not.toHaveBeenCalled();
    document.removeEventListener('keydown', dialogEscape);
  });

  it('leaves Escape to a dialog that is open above it', async () => {
    const onClose = vi.fn();
    render(
      <>
        <SideEditPane {...boardPane({ onClose })} />
        <dialog open>Discard changes?</dialog>
      </>,
    );
    await userEvent.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('takes no new pick while a save is in flight', () => {
    render(<SideEditPane {...boardPane({ saving: true })} />);
    expect(screen.getByLabelText('Connection')).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Board/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Trigger mode/ })).toBeDisabled();
  });

  it('says next to Webhook why only one side of the connection can use it (open point 2)', () => {
    const trigger = { ...notSetUp('polling'), webhookNote: 'Only one side of this connection can use Webhook.' };
    render(<SideEditPane {...boardPane({ trigger })} />);
    expect(screen.getByText('Only one side of this connection can use Webhook.')).toBeInTheDocument();
  });

  it.each([
    ['board', boardPane],
    ['repository', repositoryPane],
  ])('styles Remove from project as the danger action in the %s pane', (_side, props) => {
    render(<SideEditPane {...props({ onRemove: vi.fn() })} />);
    expect(screen.getByRole('button', { name: 'Remove from project' })).toHaveClass('danger');
  });
});
