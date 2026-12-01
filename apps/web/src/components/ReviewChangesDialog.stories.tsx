import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { ReviewChangesDialog } from './ReviewChangesDialog';

const before = { cpu: { guaranteed: 2000, maximum: 4000 }, memory: { guaranteed: 4096, maximum: 8192 } };

const meta = {
  title: 'Components/ReviewChangesDialog',
  component: ReviewChangesDialog,
  parameters: { layout: 'fullscreen' },
  args: {
    changes: [
      { id: 'a', name: 'Harbor Labs', before, after: { ...before, cpu: { guaranteed: 4000, maximum: 8000 } } },
      { id: 'b', name: 'Northwind', before, after: { ...before, memory: { guaranteed: 8192, maximum: 8192 } } },
    ],
    budget: { used: '6 CPU · 12 GB', total: '16 CPU · 64 GB' },
    onConfirm: fn(),
    onCancel: fn(),
  },
  decorators: [
    (S) => (
      <div style={{ position: 'relative', minHeight: 460 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof ReviewChangesDialog>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const OneRow: Story = { args: { changes: [meta.args.changes[0]] } };
export const OverBudget: Story = {
  args: {
    budget: {
      used: '20 CPU · 12 GB',
      total: '16 CPU · 64 GB',
      error: 'Guarantees add up to more than the platform capacity',
    },
  },
};
