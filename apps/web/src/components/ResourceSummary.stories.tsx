import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { ResourceSummary } from './ResourceSummary';

const meta = {
  title: 'Components/ResourceSummary',
  component: ResourceSummary,
  args: {
    state: 'ready',
    onRetry: fn(),
    figures: {
      cpu: { guaranteed: 4000, maximum: 8000, reserved: 2000, borrowed: 0, available: 6000 },
      memory: { guaranteed: 4096, maximum: 8192, reserved: 6144, borrowed: 2048, available: 2048 },
    },
  },
  decorators: [
    (S) => (
      <div style={{ maxWidth: 720 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof ResourceSummary>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Ready: Story = {};
export const UsageUnavailable: Story = {
  args: {
    figures: {
      cpu: { guaranteed: 4000, maximum: 4000, reserved: null, borrowed: null, available: null },
      memory: { guaranteed: 8192, maximum: 8192, reserved: null, borrowed: null, available: null },
    },
  },
};
export const Loading: Story = { args: { state: 'loading', figures: null } };
export const Empty: Story = { args: { state: 'empty', figures: null } };
export const Unset: Story = { args: { state: 'unset', figures: null } };
export const ErrorState: Story = { args: { state: 'error', figures: null } };
export const OverAllocated: Story = {
  args: {
    figures: {
      cpu: { guaranteed: 8000, maximum: 4000, reserved: 6000, borrowed: 0, available: 0 },
      memory: { guaranteed: 16384, maximum: 8192, reserved: 12288, borrowed: 0, available: 0 },
    },
  },
};
