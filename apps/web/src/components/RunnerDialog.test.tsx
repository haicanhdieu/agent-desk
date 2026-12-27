import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { RunnerDialog } from './RunnerDialog';

describe('RunnerDialog', () => {
  it('opens as New runner with a Name field and Create runner (BR-6)', () => {
    render(<RunnerDialog mode="new" onCancel={() => {}} onSubmit={() => {}} />);
    expect(screen.getByRole('dialog', { name: 'New runner' })).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Create runner' })).toBeInTheDocument();
  });

  it('submits the trimmed name (BR-6)', async () => {
    const onSubmit = vi.fn();
    render(<RunnerDialog mode="new" onCancel={() => {}} onSubmit={onSubmit} />);
    await userEvent.type(screen.getByLabelText('Name'), '  Large build  ');
    await userEvent.click(screen.getByRole('button', { name: 'Create runner' }));
    expect(onSubmit).toHaveBeenCalledWith('Large build');
  });

  it('asks for a name when it is empty and does not submit (BR-7)', async () => {
    const onSubmit = vi.fn();
    render(<RunnerDialog mode="new" onCancel={() => {}} onSubmit={onSubmit} />);
    await userEvent.click(screen.getByRole('button', { name: 'Create runner' }));
    expect(screen.getByText('Give the runner a name.')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('refuses a 65-character name and does not submit (BR-7)', async () => {
    const onSubmit = vi.fn();
    render(<RunnerDialog mode="new" initialName={'a'.repeat(65)} onCancel={() => {}} onSubmit={onSubmit} />);
    await userEvent.click(screen.getByRole('button', { name: 'Create runner' }));
    expect(screen.getByText('Use 64 characters or fewer.')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('prefills a duplicate with "<name> copy" (BR-8)', () => {
    render(<RunnerDialog mode="duplicate" sourceName="Large build" onCancel={() => {}} onSubmit={() => {}} />);
    expect(screen.getByRole('dialog', { name: 'Duplicate Large build' })).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Large build copy');
    expect(screen.getByRole('dialog')).toHaveTextContent(
      'Copies its size, network access, variables, secrets and setup script (as version 1). Secret values are copied on the server and never shown.',
    );
    expect(screen.getByRole('button', { name: 'Duplicate runner' })).toBeInTheDocument();
  });

  it('shows the name error passed in and keeps the typed name (BR-13)', () => {
    render(
      <RunnerDialog
        mode="new"
        initialName="Triage"
        nameError="Another runner in this project is called Triage."
        onCancel={() => {}}
        onSubmit={() => {}}
      />,
    );
    expect(screen.getByText('Another runner in this project is called Triage.')).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Triage');
  });

  it('shows a problem that belongs to no field with its request id (BR-51)', () => {
    render(
      <RunnerDialog
        mode="new"
        error={{ title: 'Could not create the runner', requestId: 'req-1' }}
        onCancel={() => {}}
        onSubmit={() => {}}
      />,
    );
    expect(screen.getByText('Could not create the runner')).toBeInTheDocument();
    expect(screen.getByText('Request ID: req-1')).toBeInTheDocument();
  });

  it('calls onCancel from Cancel', async () => {
    const onCancel = vi.fn();
    render(<RunnerDialog mode="new" onCancel={onCancel} onSubmit={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalled();
  });
});
