import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { SegmentedControl } from './SegmentedControl';

const options = [
  { value: 'webhook', label: 'Webhook', disabled: true, 'aria-describedby': 'why' },
  { value: 'polling', label: 'Polling' },
];

describe('SegmentedControl', () => {
  it('an option marked disabled keeps aria-disabled and its description, and a click does not pick it', async () => {
    const onChange = vi.fn();
    render(
      <>
        <span id="why">Not ready</span>
        <SegmentedControl aria-label="Mode" value="polling" options={options} onChange={onChange} />
      </>,
    );
    const webhook = screen.getByRole('radio', { name: 'Webhook' });
    expect(webhook).toHaveAttribute('aria-disabled', 'true');
    expect(webhook).toHaveAttribute('aria-describedby', 'why');
    expect(webhook).not.toBeDisabled();
    await userEvent.click(webhook);
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('radio', { name: 'Polling' })).not.toHaveAttribute('aria-disabled');
  });

  it('arrow keys skip a disabled option', async () => {
    const onChange = vi.fn();
    render(
      <SegmentedControl
        aria-label="Mode"
        value="polling"
        options={[...options, { value: 'manual', label: 'Manual' }]}
        onChange={onChange}
      />,
    );
    screen.getByRole('radio', { name: 'Polling' }).focus();
    await userEvent.keyboard('{ArrowLeft}');
    expect(onChange).toHaveBeenLastCalledWith('manual');
    await userEvent.keyboard('{Home}');
    expect(onChange).toHaveBeenLastCalledWith('polling');
  });

  it('picks an enabled option by click', async () => {
    const onChange = vi.fn();
    render(<SegmentedControl aria-label="Mode" value="webhook" options={options} onChange={onChange} />);
    await userEvent.click(screen.getByRole('radio', { name: 'Polling' }));
    expect(onChange).toHaveBeenCalledWith('polling');
  });
});
