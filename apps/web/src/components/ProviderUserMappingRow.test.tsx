import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  ProviderUserMappingRow,
  type ProviderUserMappingRowProps,
  type ProviderUserMappingRowView,
} from './ProviderUserMappingRow';

const row: ProviderUserMappingRowView = {
  id: 'm1',
  providerUserId: '4120938',
  login: 'kim-hale',
  userName: 'Kim Hale',
  userEmail: 'kim.hale@harborlabs.dev',
};

function setup(over: Partial<ProviderUserMappingRowProps> = {}) {
  const onRemove = vi.fn();
  render(
    <table>
      <tbody>
        <ProviderUserMappingRow
          row={row}
          providerKind="github"
          providerName="GitHub"
          canDelete
          onRemove={onRemove}
          {...over}
        />
      </tbody>
    </table>,
  );
  return { onRemove };
}

describe('ProviderUserMappingRow', () => {
  it('shows the login, the stable id, the name and the email', () => {
    setup();
    expect(screen.getByText('@kim-hale')).toBeInTheDocument();
    expect(screen.getByText('id 4120938')).toBeInTheDocument();
    expect(screen.getByText('Kim Hale')).toBeInTheDocument();
    expect(screen.getByText('kim.hale@harborlabs.dev')).toBeInTheDocument();
  });

  it('labels its cells for the phone card layout', () => {
    setup();
    const cells = screen.getAllByRole('cell');
    expect(cells[0]).toHaveAttribute('data-label', 'GitHub user');
    expect(cells[1]).toHaveAttribute('data-label', 'Agent Desk user');
  });

  it('leaves out the email when there is none', () => {
    setup({ row: { ...row, userEmail: null } });
    expect(screen.getByText('Kim Hale')).toBeInTheDocument();
    expect(screen.queryByText('kim.hale@harborlabs.dev')).not.toBeInTheDocument();
  });

  it('removes the row by its login', async () => {
    const user = userEvent.setup();
    const { onRemove } = setup();
    await user.click(screen.getByRole('button', { name: 'Remove the mapping for @kim-hale' }));
    expect(onRemove).toHaveBeenCalledWith(row);
  });

  it('has no Remove for a reader', () => {
    setup({ canDelete: false });
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('is busy while the removal is in flight, and cannot be removed twice', async () => {
    const user = userEvent.setup();
    const { onRemove } = setup({ busy: true });
    const button = screen.getByRole('button', { name: 'Remove the mapping for @kim-hale' });
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent('Removing…');
    await user.click(button);
    expect(onRemove).not.toHaveBeenCalled();
  });
});
