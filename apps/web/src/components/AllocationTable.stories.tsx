import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { AllocationTable, type AllocationTableRow } from './AllocationTable';

const rows: AllocationTableRow[] = [
  {
    id: 'a',
    name: 'Harbor Labs',
    limits: { cpu: { guaranteed: 4000, maximum: 8000 }, memory: { guaranteed: 16384, maximum: 32768 } },
    reserved: { cpu: 6000, memory: 20480 },
    borrowed: { cpu: 2000, memory: 4096 },
  },
  {
    id: 'b',
    name: 'Northwind',
    limits: { cpu: { guaranteed: 2000, maximum: 4000 }, memory: { guaranteed: 8192, maximum: 16384 } },
    reserved: { cpu: 1000, memory: 2048 },
    borrowed: { cpu: 0, memory: 0 },
  },
  {
    id: 'c',
    name: 'Fresh org',
    limits: { cpu: { guaranteed: 0, maximum: 0 }, memory: { guaranteed: 0, maximum: 0 } },
    reserved: null,
    borrowed: null,
  },
];

const meta = {
  title: 'Components/AllocationTable',
  component: AllocationTable,
  args: {
    rows,
    editable: true,
    staged: {},
    errors: {},
    footer: { used: '6 CPU · 24 GB', total: '16 CPU · 64 GB' },
    onChange: fn(),
  },
} satisfies Meta<typeof AllocationTable>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ReadOnly: Story = { args: { editable: false } };
export const Empty: Story = { args: { rows: [], footer: null } };
export const StagedChanges: Story = {
  args: {
    staged: {
      b: { cpu: { guaranteed: 3000, maximum: 4000 }, memory: { guaranteed: 8192, maximum: 16384 } },
    },
  },
};
export const FieldErrors: Story = {
  args: {
    staged: {
      b: { cpu: { guaranteed: 3000, maximum: 40000 }, memory: { guaranteed: 8192, maximum: 16384 } },
    },
    errors: { b: { cpuMaximum: 'Maximum is larger than the platform capacity' } },
    footer: { used: '20 CPU · 24 GB', total: '16 CPU · 64 GB' },
  },
};
export const Disabled: Story = { args: { disabledHint: 'Set limits for this organization first' } };
