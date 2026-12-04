import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { AllocationTable, type AllocationTableProps, type AllocationTableRow } from './AllocationTable';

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

function setup(over: Partial<AllocationTableProps> = {}) {
  const onChange = vi.fn();
  render(<AllocationTable rows={rows} editable staged={{}} errors={{}} footer={null} onChange={onChange} {...over} />);
  return { onChange };
}

const rowOf = (name: string) => {
  const row = screen.getByRole('row', { name: new RegExp(name) });
  return row;
};

describe('AllocationTable', () => {
  it('shows a row per entity with editable cores and GB', () => {
    setup();
    expect(screen.getByLabelText('Org A Guaranteed CPU (cores)')).toHaveValue('2');
    expect(screen.getByLabelText('Org A Maximum Memory (GB)')).toHaveValue('8');
  });

  it('says so next to a cell whose text is not a number, and tells the screen', async () => {
    const onInvalidChange = vi.fn();
    setup({ onInvalidChange });
    const input = screen.getByLabelText('Org A Guaranteed CPU (cores)');
    await userEvent.clear(input);
    await userEvent.type(input, 'abc');
    expect(input).toHaveAccessibleDescription(/Enter a number/);
    expect(onInvalidChange).toHaveBeenLastCalledWith(true);

    await userEvent.clear(input);
    await userEvent.type(input, '3');
    expect(screen.queryByText('Enter a number')).not.toBeInTheDocument();
    expect(onInvalidChange).toHaveBeenLastCalledWith(false);
  });

  it('reports an edited cell as the whole row of limits', async () => {
    const { onChange } = setup();
    const input = screen.getByLabelText('Org A Guaranteed CPU (cores)');
    await userEvent.clear(input);
    await userEvent.type(input, '3');
    expect(onChange).toHaveBeenLastCalledWith('a', {
      cpu: { guaranteed: 3000, maximum: 4000 },
      memory: { guaranteed: 4096, maximum: 8192 },
    });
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
    expect(screen.getByLabelText('Org A Guaranteed CPU (cores)')).toHaveValue('3');
  });

  it('says "No limits set yet" for a row at 0 and 0', () => {
    setup();
    expect(within(rowOf('Org B')).getByText('No limits set yet')).toBeInTheDocument();
  });

  it('groups Guaranteed, Maximum, Running now and Borrowed over CPU (cores) and Memory (GB) sub-columns', () => {
    setup();
    for (const group of ['Guaranteed', 'Maximum', 'Running now', 'Borrowed']) {
      const head = screen.getByRole('columnheader', { name: group });
      expect(head).toHaveAttribute('colspan', '2');
      expect(head).toHaveAttribute('scope', 'colgroup');
    }
    expect(screen.getAllByRole('columnheader', { name: 'CPU (cores)' })).toHaveLength(4);
    expect(screen.getAllByRole('columnheader', { name: 'Memory (GB)' })).toHaveLength(4);
    expect(screen.getByRole('columnheader', { name: 'Name' })).toHaveAttribute('rowspan', '2');
  });

  it('puts one input per dimension in its own cell', () => {
    setup();
    const cells = within(rowOf('Org A')).getAllByRole('cell');
    expect(within(cells[0]!).getByLabelText('Org A Guaranteed CPU (cores)')).toBeInTheDocument();
    expect(within(cells[1]!).getByLabelText('Org A Guaranteed Memory (GB)')).toBeInTheDocument();
    expect(within(cells[2]!).getByLabelText('Org A Maximum CPU (cores)')).toBeInTheDocument();
    expect(within(cells[3]!).getByLabelText('Org A Maximum Memory (GB)')).toBeInTheDocument();
  });

  it('shows running and borrowed as separate CPU and Memory values, and Unavailable when the gate cannot be read', () => {
    setup();
    const cells = within(rowOf('Org A')).getAllByRole('cell');
    expect(cells.slice(4).map((c) => c.textContent)).toEqual(['1 CPU', '2 GB', '0 CPU', '0 GB']);
    const unavailable = within(rowOf('Org B')).getAllByText('Unavailable');
    expect(unavailable.length).toBe(4);
  });

  it('shows field errors on the matching input', () => {
    setup({ errors: { a: { memoryMaximum: 'Maximum is larger than the platform capacity' } } });
    expect(screen.getByLabelText('Org A Maximum Memory (GB)')).toHaveAccessibleDescription(
      'Maximum is larger than the platform capacity',
    );
    expect(screen.getByLabelText('Org A Maximum Memory (GB)')).toHaveAttribute('aria-invalid', 'true');
  });

  it('renders the budget footer', () => {
    setup({ footer: { used: '10 CPU · 40 GB', total: '16 CPU · 64 GB' } });
    expect(screen.getByText('Budget: 10 CPU · 40 GB of 16 CPU · 64 GB guaranteed')).toBeInTheDocument();
  });

  it('has no inputs when not editable', () => {
    setup({ editable: false });
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(within(rowOf('Org A')).getAllByText('2 CPU').length).toBeGreaterThan(0);
  });

  it('shows an empty state with no rows', () => {
    setup({ rows: [] });
    expect(screen.getByText('Nothing to allocate yet')).toBeInTheDocument();
  });

  it('shows a hint instead of inputs when rows are disabled', () => {
    setup({ disabledHint: 'Set limits for this organization first' });
    expect(screen.getByText('Set limits for this organization first')).toBeInTheDocument();
    for (const box of screen.getAllByRole('textbox')) expect(box).toBeDisabled();
  });
});
