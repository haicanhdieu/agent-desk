import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { EffortPicker, NO_EFFORT_HELP } from './EffortPicker';

describe('EffortPicker', () => {
  it('lists Default first, then the levels', () => {
    render(<EffortPicker levels={['low', 'high']} value={null} onChange={() => {}} />);
    const options = screen.getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual(['Default', 'low', 'high']);
    expect(screen.getByLabelText('Effort')).toHaveDisplayValue('Default');
  });

  it('shows the saved level as selected', () => {
    render(<EffortPicker levels={['low', 'high']} value="high" onChange={() => {}} />);
    expect(screen.getByLabelText('Effort')).toHaveValue('high');
  });

  it('reports a level, and null for Default', async () => {
    const onChange = vi.fn();
    render(<EffortPicker levels={['low', 'high']} value="low" onChange={onChange} />);
    await userEvent.selectOptions(screen.getByLabelText('Effort'), 'high');
    expect(onChange).toHaveBeenLastCalledWith('high');
    await userEvent.selectOptions(screen.getByLabelText('Effort'), 'Default');
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it('is disabled with help text when the agent has no effort levels', () => {
    render(<EffortPicker levels={[]} value={null} onChange={() => {}} />);
    expect(screen.getByLabelText('Effort')).toBeDisabled();
    expect(screen.getByLabelText('Effort')).toHaveDisplayValue('Default');
    expect(screen.getByLabelText('Effort')).toHaveAccessibleDescription(NO_EFFORT_HELP);
  });

  it('is disabled without the no-setting claim when the levels are unknown', () => {
    render(<EffortPicker levels={undefined} value={null} onChange={() => {}} />);
    expect(screen.getByLabelText('Effort')).toBeDisabled();
    expect(screen.getByLabelText('Effort')).not.toHaveAccessibleDescription(NO_EFFORT_HELP);
  });

  it('stays editable when a saved effort is not in the levels, so it can be set back to Default', async () => {
    const onChange = vi.fn();
    render(<EffortPicker levels={[]} value="high" onChange={onChange} />);
    expect(screen.getByLabelText('Effort')).toBeEnabled();
    expect(screen.getByLabelText('Effort')).toHaveValue('high');
    await userEvent.selectOptions(screen.getByLabelText('Effort'), 'Default');
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it('shows an error message on the field', () => {
    render(<EffortPicker levels={['low']} value="low" onChange={() => {}} error="Not supported." />);
    expect(screen.getByLabelText('Effort')).toHaveAccessibleDescription('Not supported.');
  });
});
