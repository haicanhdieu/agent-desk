import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { RunnerSizeFields, type RunnerSizeFieldsProps } from './RunnerSizeFields';

function setup(over: Partial<RunnerSizeFieldsProps> = {}) {
  const onChange = vi.fn();
  render(
    <RunnerSizeFields
      value={{ cpuMillicores: 1000, memoryMiB: 2048 }}
      maximum={{ cpuMillicores: 4000, memoryMiB: 8192 }}
      readOnly={false}
      errors={{}}
      onChange={onChange}
      {...over}
    />,
  );
  return { onChange };
}

describe('RunnerSizeFields', () => {
  it('shows CPU in cores and memory in GB', () => {
    setup();
    expect(screen.getByLabelText('CPU (cores)')).toHaveValue('1');
    expect(screen.getByLabelText('Memory (GB)')).toHaveValue('2');
  });

  it('reports a typed value in millicores', async () => {
    const { onChange } = setup();
    const cpu = screen.getByLabelText('CPU (cores)');
    await userEvent.clear(cpu);
    await userEvent.type(cpu, '2');
    expect(onChange).toHaveBeenLastCalledWith({ cpuMillicores: 2000, memoryMiB: 2048 });
  });

  it('reports a typed memory value in MiB', async () => {
    const { onChange } = setup();
    const mem = screen.getByLabelText('Memory (GB)');
    await userEvent.clear(mem);
    await userEvent.type(mem, '4');
    expect(onChange).toHaveBeenLastCalledWith({ cpuMillicores: 1000, memoryMiB: 4096 });
  });

  it('shows Runs at once as the lower of the CPU and memory fit, and it cannot be typed', () => {
    setup();
    const out = screen.getByRole('status', { name: 'Runs at once' });
    expect(out).toHaveTextContent('4');
    expect(screen.queryByRole('textbox', { name: 'Runs at once' })).not.toBeInTheDocument();
  });

  it('is bound by memory when memory fits fewer runs', () => {
    setup({ value: { cpuMillicores: 1000, memoryMiB: 3072 } });
    expect(screen.getByRole('status', { name: 'Runs at once' })).toHaveTextContent('2');
  });

  it('shows 0 and a hint when no limits are set', () => {
    setup({ maximum: { cpuMillicores: 0, memoryMiB: 0 } });
    expect(screen.getByRole('status', { name: 'Runs at once' })).toHaveTextContent('0');
    expect(screen.getByText('No limits set yet.')).toBeInTheDocument();
  });

  it('warns when the runner size is above the maximum', () => {
    setup({ value: { cpuMillicores: 5000, memoryMiB: 2048 } });
    expect(
      screen.getByText(
        'Runner size is above the project maximum. New runs on this runner will fail until you lower it.',
      ),
    ).toBeInTheDocument();
  });

  it('draws no Runs at once, no maximum and no warning when the maximum is unknown (BR-45)', () => {
    setup({ maximum: null, value: { cpuMillicores: 5000, memoryMiB: 2048 } });
    expect(screen.queryByRole('status', { name: 'Runs at once' })).not.toBeInTheDocument();
    expect(screen.queryByText('Runs at once')).not.toBeInTheDocument();
    expect(screen.queryByText(/above the project maximum/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('CPU (cores)')).toBeInTheDocument();
  });

  it('says the size is for each run on this runner (BR-45)', () => {
    setup();
    expect(screen.getByText(/CPU and memory reserved for each run\./)).toBeInTheDocument();
    expect(screen.getByText(/Runs at once is worked out from your project's maximum\./)).toBeInTheDocument();
  });

  it('links field errors to their inputs', () => {
    setup({ errors: { cpu: "Runner size is larger than this project's maximum" } });
    const cpu = screen.getByLabelText('CPU (cores)');
    expect(cpu).toHaveAttribute('aria-invalid', 'true');
    expect(cpu).toHaveAccessibleDescription(/Runner size is larger than this project's maximum/);
  });

  it('says so next to a field whose text is not a number, and tells the screen', async () => {
    const onInvalidChange = vi.fn();
    const { onChange } = setup({ onInvalidChange });
    const cpu = screen.getByLabelText('CPU (cores)');
    await userEvent.clear(cpu);
    await userEvent.type(cpu, 'abc');
    expect(cpu).toHaveAttribute('aria-invalid', 'true');
    expect(cpu).toHaveAccessibleDescription(/Enter a number/);
    expect(onInvalidChange).toHaveBeenLastCalledWith(true);
    expect(onChange).not.toHaveBeenCalled();

    await userEvent.clear(cpu);
    await userEvent.type(cpu, '2');
    expect(screen.queryByText('Enter a number')).not.toBeInTheDocument();
    expect(onInvalidChange).toHaveBeenLastCalledWith(false);
  });

  it('disables the inputs when read-only', () => {
    setup({ readOnly: true });
    expect(screen.getByLabelText('CPU (cores)')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('Memory (GB)')).toHaveAttribute('readonly');
  });
});
