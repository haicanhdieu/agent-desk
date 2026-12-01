import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { AllocationForm, type AllocationFormProps } from './AllocationForm';

const value = {
  cpu: { guaranteed: 2000, maximum: 4000 },
  memory: { guaranteed: 4096, maximum: 8192 },
};

function setup(over: Partial<AllocationFormProps> = {}) {
  const onChange = vi.fn();
  render(<AllocationForm value={value} readOnly={false} errors={{}} onChange={onChange} {...over} />);
  return { onChange };
}

describe('AllocationForm', () => {
  it('shows the four limits in cores and GB', () => {
    setup();
    expect(screen.getByLabelText('Guaranteed CPU (cores)')).toHaveValue('2');
    expect(screen.getByLabelText('Maximum CPU (cores)')).toHaveValue('4');
    expect(screen.getByLabelText('Guaranteed Memory (GB)')).toHaveValue('4');
    expect(screen.getByLabelText('Maximum Memory (GB)')).toHaveValue('8');
  });

  it('shows Borrowable as a derived read-only figure', () => {
    setup();
    expect(screen.getByText('Borrowable CPU: 2 cores')).toBeInTheDocument();
    expect(screen.getByText('Borrowable Memory: 4 GB')).toBeInTheDocument();
  });

  it('reports an edit with the other limits kept', async () => {
    const { onChange } = setup();
    const input = screen.getByLabelText('Maximum CPU (cores)');
    await userEvent.clear(input);
    await userEvent.type(input, '6');
    expect(onChange).toHaveBeenLastCalledWith({ ...value, cpu: { guaranteed: 2000, maximum: 6000 } });
  });

  it('shows an inline error on the field', () => {
    setup({ errors: { cpuMaximum: "Maximum is larger than this organization's maximum" } });
    expect(screen.getByLabelText('Maximum CPU (cores)')).toHaveAccessibleDescription(
      "Maximum is larger than this organization's maximum",
    );
  });

  it('has no edit controls when read-only', () => {
    setup({ readOnly: true });
    for (const box of screen.getAllByRole('textbox')) expect(box).toHaveAttribute('readonly');
  });
});
