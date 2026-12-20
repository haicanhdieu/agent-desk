import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { runnerSpawnerNames } from '@/mocks/runners';
import { DeleteRunnerDialog, type DeleteRunnerDialogProps } from './DeleteRunnerDialog';

// Omit over a union keeps only the keys every member has, so it is spread over each member.
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type SetupProps = DistributiveOmit<DeleteRunnerDialogProps, 'onKeep' | 'onDelete' | 'name'> & { name?: string };

function setup(props: SetupProps) {
  const onKeep = vi.fn();
  const onDelete = vi.fn();
  render(<DeleteRunnerDialog name="Large build" {...props} onKeep={onKeep} onDelete={onDelete} />);
  return { onKeep, onDelete };
}

describe('DeleteRunnerDialog', () => {
  it('Keep it calls nothing but onKeep (BR-15)', async () => {
    const { onKeep, onDelete } = setup({ state: 'confirm' });
    expect(screen.getByRole('dialog', { name: 'Delete the runner Large build?' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(onKeep).toHaveBeenCalledTimes(1);
    expect(onDelete).not.toHaveBeenCalled();
  });

  it('Delete runner calls onDelete (BR-15)', async () => {
    const { onDelete } = setup({ state: 'confirm' });
    await userEvent.click(screen.getByRole('button', { name: 'Delete runner' }));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it('names the default runner and says to make another default first (BR-16)', () => {
    setup({ state: 'blockedDefault', name: 'Default' });
    expect(screen.getByText('Default is the default runner')).toBeInTheDocument();
    expect(screen.getByText('Make another runner the default first, then delete this one.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete runner' })).not.toBeInTheDocument();
  });

  it('names the spawners that pick the runner, five and a count of the rest (BR-17)', () => {
    setup({ state: 'blockedSpawners', spawners: { count: runnerSpawnerNames.length, names: runnerSpawnerNames } });
    expect(screen.getByText('7 spawners use this runner')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Move Build user stories, Review pull requests, Nightly e2e, Release notes, Docs preview and 2 more to another runner under Where, then delete this one.',
      ),
    ).toBeInTheDocument();
  });

  it('gives the count only when the spawner names are not available (BR-17)', () => {
    setup({ state: 'blockedSpawners', spawners: { count: 1 } });
    expect(screen.getByText('A spawner uses this runner')).toBeInTheDocument();
    expect(screen.getByText('Move it to another runner under Where, then delete this one.')).toBeInTheDocument();
  });

  it('says a run still uses the runner (BR-18)', () => {
    setup({ state: 'blockedRuns' });
    expect(screen.getByText('Large build has runs still going')).toBeInTheDocument();
    expect(screen.getByText('Wait for them to finish, or stop them, then delete this runner.')).toBeInTheDocument();
  });

  it("shows the API's own reason when the server blocks it (BR-18)", () => {
    setup({ state: 'blockedServer', reason: { title: 'A run started', detail: 'Try again when it ends.' } });
    expect(screen.getByText('A run started')).toBeInTheDocument();
    expect(screen.getByText('Try again when it ends.')).toBeInTheDocument();
  });

  it('renders a hostile runner name as text (BR-15)', () => {
    const hostile = '<img src=x onerror=alert(1)>';
    setup({ state: 'confirm', name: hostile });
    expect(screen.getByRole('dialog', { name: `Delete the runner ${hostile}?` })).toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull();
  });
});
