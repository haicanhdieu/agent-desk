import { PACKAGE_MANAGER_GROUPS } from '@agentdesk/contracts';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { packageManagerGroups } from '@/mocks/runners';
import { PackageManagerListDialog } from './PackageManagerListDialog';

const open = (onClose: () => void = () => undefined) =>
  render(<PackageManagerListDialog groups={packageManagerGroups} onClose={onClose} />);

describe('PackageManagerListDialog', () => {
  it('the story groups equal the contract list', () => {
    expect(packageManagerGroups).toEqual(PACKAGE_MANAGER_GROUPS);
  });

  it('shows every site of every group', () => {
    open();
    for (const group of PACKAGE_MANAGER_GROUPS) {
      expect(screen.getByRole('heading', { name: group.name })).toBeInTheDocument();
      expect(screen.getByText(group.sites.join(', '))).toBeInTheDocument();
    }
  });

  it('the scroll box takes focus and is labelled', () => {
    open();
    const box = screen.getByRole('group', { name: 'Package manager list sites' });
    box.focus();
    expect(box).toHaveFocus();
  });

  it('Escape closes it', async () => {
    const onClose = vi.fn();
    open(onClose);
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
  });

  it('Close closes it', async () => {
    const onClose = vi.fn();
    open(onClose);
    // The header's icon button and the footer's button share the name; the footer's is last.
    await userEvent.click(screen.getAllByRole('button', { name: 'Close' }).at(-1) as HTMLElement);
    expect(onClose).toHaveBeenCalled();
  });
});
