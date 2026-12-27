import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { limitsDraft, limitsPane } from '@/mocks/limits';
import { LimitsPane } from './LimitsPane';

describe('LimitsPane', () => {
  it('takes the focus when it opens, and closes on Escape', async () => {
    const onClose = vi.fn();
    render(<LimitsPane {...limitsPane('live', { onClose })} />);
    expect(screen.getByRole('complementary', { name: 'Edit live runs' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps Save limits off until the form can be saved', () => {
    const { rerender } = render(<LimitsPane {...limitsPane('fresh')} />);
    expect(screen.getByRole('button', { name: 'Save limits' })).toBeDisabled();
    rerender(<LimitsPane {...limitsPane('fresh', { canSave: true })} />);
    expect(screen.getByRole('button', { name: 'Save limits' })).toBeEnabled();
  });

  it('turns the fields off and marks the button busy while saving', () => {
    render(<LimitsPane {...limitsPane('live', { canSave: true, saving: true })} />);
    expect(screen.getByRole('button', { name: 'Saving…' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByLabelText('Run time limit')).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'Automatic resumes after a crash' })).toBeDisabled();
  });

  it('describes a time field with its range, help and message', () => {
    render(<LimitsPane {...limitsPane('live', { errors: { idleEndSeconds: 'Wrong value.' } })} />);
    const field = screen.getByLabelText('Pause after no activity');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveAccessibleDescription(
      '30 seconds to 10 minutes A run in Needs you becomes Paused. A Done run becomes Succeeded. Wrong value.',
    );
  });

  it('describes the automatic resumes number with its range, help and message', () => {
    render(<LimitsPane {...limitsPane('live', { errors: { autoResumeMax: 'Wrong value.' } })} />);
    expect(screen.getByLabelText('Automatic resumes after a crash, times in a row')).toHaveAccessibleDescription(
      '1 to 10 When the agent crashes or its runner is lost. After the last try the run stays Paused. Wrong value.',
    );
  });

  it('offers seconds for the idle time and keeps the number when the unit changes', async () => {
    const onChange = vi.fn();
    render(<LimitsPane {...limitsPane('live', { onChange })} />);
    await userEvent.selectOptions(screen.getByLabelText('Pause after no activity unit'), 'seconds');
    expect(onChange).toHaveBeenCalledWith({ idleEndSeconds: { value: '5', unit: 'seconds' } });
  });

  it('shows the detail behind a help button only when asked', async () => {
    render(<LimitsPane {...limitsPane('fresh')} />);
    const more = screen.getByRole('button', { name: 'What counts?' });
    expect(screen.queryByText(/Every run on the ticket/)).not.toBeInTheDocument();
    await userEvent.click(more);
    expect(more).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/Every run on the ticket/)).toBeInTheDocument();
  });

  it('keeps what was typed when a choice goes to No limit', async () => {
    const onChange = vi.fn();
    render(<LimitsPane {...limitsPane('fresh', { onChange })} />);
    await userEvent.click(screen.getByRole('radio', { name: 'No limit' }));
    expect(onChange).toHaveBeenCalledWith({ maxRunsPerTicket: { on: false, value: '5' } });
  });

  it('hides the two session settings when succeeded sessions are off', () => {
    render(<LimitsPane {...limitsPane('saved', { draft: limitsDraft({ done: false }) })} />);
    expect(screen.getByRole('switch', { name: 'Keep succeeded sessions' })).not.toBeChecked();
    expect(screen.queryByLabelText('Keep for')).not.toBeInTheDocument();
    expect(screen.queryByRole('radiogroup', { name: 'Sessions to keep at most' })).not.toBeInTheDocument();
    expect(
      screen.getByText("New succeeded runs can't be reopened. Sessions already saved keep their date."),
    ).toBeInTheDocument();
  });

  it('shows a failed save above the buttons', () => {
    render(<LimitsPane {...limitsPane('saved', { error: 'Not saved. Something went wrong. Try again.' })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Not saved. Something went wrong. Try again.');
  });
});
