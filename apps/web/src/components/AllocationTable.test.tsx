import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  AllocationTable,
  type AllocationTableProps,
  type AllocationTableRow,
  type DimensionBounds,
  type RowBounds,
} from './AllocationTable';

const rows: AllocationTableRow[] = [
  {
    id: 'a',
    name: 'Org A',
    limits: { cpu: { guaranteed: 2000, maximum: 4000 }, memory: { guaranteed: 4096, maximum: 8192 } },
    reserved: { cpu: 1000, memory: 2048 },
    borrowed: { cpu: 0, memory: 0 },
  },
  {
    id: 'b',
    name: 'Org B',
    limits: { cpu: { guaranteed: 0, maximum: 0 }, memory: { guaranteed: 0, maximum: 0 } },
    reserved: null,
    borrowed: null,
  },
];

const boundsOf = (cpu: DimensionBounds): RowBounds => ({ cpu, memory: { ceiling: 32768, guaranteeLeft: 8192 } });
const bounds: AllocationTableProps['bounds'] = {
  a: boundsOf({ ceiling: 16000, guaranteeLeft: 3000 }),
  b: boundsOf({ ceiling: 16000, guaranteeLeft: 1000 }),
};

function setup(over: Partial<AllocationTableProps> = {}) {
  const onChange = vi.fn();
  render(
    <AllocationTable
      rows={rows}
      editable
      staged={{}}
      errors={{}}
      footer={null}
      bounds={bounds}
      onChange={onChange}
      {...over}
    />,
  );
  return { onChange };
}

const rowOf = (name: string) => screen.getByRole('listitem', { name });

describe('AllocationTable', () => {
  it('is a list of row blocks with sliders and no table or text boxes', () => {
    setup();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getAllByRole('slider')).toHaveLength(8);
  });

  it('labels each handle with the name, the limit and the resource', () => {
    setup();
    expect(screen.getByRole('slider', { name: 'Org A Guaranteed CPU (cores)' })).toHaveValue('2000');
    expect(screen.getByRole('slider', { name: 'Org A Maximum CPU (cores)' })).toHaveValue('4000');
    expect(screen.getByRole('slider', { name: 'Org A Guaranteed Memory (GB)' })).toHaveValue('4096');
    expect(screen.getByRole('slider', { name: 'Org A Maximum Memory (GB)' })).toHaveValue('8192');
  });

  it('shows the exact values as text beside the slider', () => {
    setup();
    const cpu = within(rowOf('Org A')).getByRole('group', { name: 'CPU' });
    expect(within(cpu).getByText('Guaranteed 2 CPU')).toBeInTheDocument();
    expect(within(cpu).getByText('Maximum 4 CPU')).toBeInTheDocument();
    const memory = within(rowOf('Org A')).getByRole('group', { name: 'Memory' });
    expect(within(memory).getByText('Maximum 8 GB')).toBeInTheDocument();
  });

  it('reports a moved handle as the whole row of limits', () => {
    const { onChange } = setup();
    fireEvent.change(screen.getByRole('slider', { name: 'Org A Guaranteed CPU (cores)' }), {
      target: { value: '3000' },
    });
    expect(onChange).toHaveBeenLastCalledWith('a', {
      cpu: { guaranteed: 3000, maximum: 4000 },
      memory: { guaranteed: 4096, maximum: 8192 },
    });
  });

  it('keeps Guaranteed from passing Maximum', () => {
    const { onChange } = setup();
    fireEvent.change(screen.getByRole('slider', { name: 'Org A Guaranteed CPU (cores)' }), {
      target: { value: '5000' },
    });
    expect(onChange).toHaveBeenLastCalledWith(
      'a',
      expect.objectContaining({ cpu: { guaranteed: 3000, maximum: 4000 } }),
    );
  });

  it('stops Guaranteed at the parent guarantee left and says why', () => {
    const { onChange } = setup({
      bounds: { ...bounds, a: boundsOf({ ceiling: 16000, guaranteeLeft: 2500 }) },
    });
    fireEvent.change(screen.getByRole('slider', { name: 'Org A Guaranteed CPU (cores)' }), {
      target: { value: '3000' },
    });
    expect(onChange).toHaveBeenLastCalledWith(
      'a',
      expect.objectContaining({ cpu: { guaranteed: 2500, maximum: 4000 } }),
    );
    const cpu = within(rowOf('Org A')).getByRole('group', { name: 'CPU' });
    expect(within(cpu).getByRole('status')).toHaveTextContent(/guarantee left/i);
  });

  it('keeps Maximum from passing the parent maximum', () => {
    const { onChange } = setup({
      bounds: { ...bounds, a: boundsOf({ ceiling: 4500, guaranteeLeft: 3000 }) },
    });
    fireEvent.change(screen.getByRole('slider', { name: 'Org A Maximum CPU (cores)' }), { target: { value: '4500' } });
    expect(onChange).toHaveBeenLastCalledWith(
      'a',
      expect.objectContaining({ cpu: { guaranteed: 2000, maximum: 4500 } }),
    );
    expect(screen.getByRole('slider', { name: 'Org A Maximum CPU (cores)' })).toHaveAttribute('max', '4500');
  });

  it('moves ten steps on PageUp and PageDown', () => {
    const { onChange } = setup();
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Org A Maximum CPU (cores)' }), { key: 'PageUp' });
    expect(onChange).toHaveBeenLastCalledWith(
      'a',
      expect.objectContaining({ cpu: { guaranteed: 2000, maximum: 6500 } }),
    );
  });

  it('marks staged rows and leaves the others unmarked', () => {
    setup({
      staged: { a: { cpu: { guaranteed: 3000, maximum: 4000 }, memory: { guaranteed: 4096, maximum: 8192 } } },
    });
    expect(rowOf('Org A')).toHaveAttribute('data-staged', 'true');
    expect(within(rowOf('Org A')).getByText('Changed')).toBeInTheDocument();
    expect(rowOf('Org B')).not.toHaveAttribute('data-staged');
  });

  it('shows the staged value instead of the saved one', () => {
    setup({
      staged: { a: { cpu: { guaranteed: 3000, maximum: 4000 }, memory: { guaranteed: 4096, maximum: 8192 } } },
    });
    expect(screen.getByRole('slider', { name: 'Org A Guaranteed CPU (cores)' })).toHaveValue('3000');
  });

  it('says "No limits set yet" for a row at 0 and 0', () => {
    setup();
    expect(within(rowOf('Org B')).getByText('No limits set yet')).toBeInTheDocument();
  });

  it('shows running and borrowed under each slider, and Usage unavailable when the gate cannot be read', () => {
    setup();
    const cpu = within(rowOf('Org A')).getByRole('group', { name: 'CPU' });
    expect(within(cpu).getByText('Running now 1 CPU · Borrowed 0 CPU')).toBeInTheDocument();
    const memory = within(rowOf('Org A')).getByRole('group', { name: 'Memory' });
    expect(within(memory).getByText('Running now 2 GB · Borrowed 0 GB')).toBeInTheDocument();
    expect(within(rowOf('Org B')).getAllByText('Usage unavailable')).toHaveLength(2);
  });

  it('shows field errors on the matching handle', () => {
    setup({ errors: { a: { memoryMaximum: 'Maximum is larger than the platform capacity' } } });
    const handle = screen.getByRole('slider', { name: 'Org A Maximum Memory (GB)' });
    expect(handle).toHaveAccessibleDescription('Maximum is larger than the platform capacity');
    expect(handle).toHaveAttribute('aria-invalid', 'true');
  });

  it('renders the budget footer', () => {
    setup({ footer: { used: '10 CPU · 40 GB', total: '16 CPU · 64 GB' } });
    expect(screen.getByText('Budget: 10 CPU · 40 GB of 16 CPU · 64 GB guaranteed')).toBeInTheDocument();
  });

  it('has no handles when not editable, but keeps the values', () => {
    setup({ editable: false });
    expect(screen.queryByRole('slider')).not.toBeInTheDocument();
    expect(within(rowOf('Org A')).getByText('Guaranteed 2 CPU')).toBeInTheDocument();
  });

  it('shows an empty state with no rows', () => {
    setup({ rows: [] });
    expect(screen.getByText('Nothing to allocate yet')).toBeInTheDocument();
  });

  it('shows a hint once and disables every handle when rows are disabled', () => {
    setup({ disabledHint: 'Set limits for this organization first' });
    expect(screen.getAllByText('Set limits for this organization first')).toHaveLength(1);
    for (const handle of screen.getAllByRole('slider')) expect(handle).toBeDisabled();
  });

  it('falls back to the largest maximum in the table when no bounds are given', () => {
    setup({ bounds: undefined });
    expect(screen.getByRole('slider', { name: 'Org B Maximum CPU (cores)' })).toHaveAttribute('max', '4000');
  });
});
