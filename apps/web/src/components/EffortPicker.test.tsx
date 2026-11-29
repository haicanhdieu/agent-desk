import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { EffortPicker } from './EffortPicker';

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

  it('renders nothing when the agent has no effort levels', () => {
    const { container } = render(<EffortPicker levels={[]} value={null} onChange={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows an error message on the field', () => {
    render(<EffortPicker levels={['low']} value="low" onChange={() => {}} error="Not supported." />);
    expect(screen.getByLabelText('Effort')).toHaveAccessibleDescription('Not supported.');
  });
});
