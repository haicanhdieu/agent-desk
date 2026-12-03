import type { Meta, StoryObj } from '@storybook/react-vite';
import { ResourceMeter } from './ResourceMeter';

const meta = {
  title: 'Components/ResourceMeter',
  component: ResourceMeter,
  args: {
    label: 'Memory',
    figures: { guaranteed: 4096, maximum: 8192, reserved: 6144, borrowed: 2048, available: 2048 },
  },
  decorators: [
    (S) => (
      <div style={{ width: 360 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof ResourceMeter>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Borrowing: Story = {};
export const WithinGuarantee: Story = {
  args: {
    label: 'CPU',
    figures: { guaranteed: 2000, maximum: 4000, reserved: 1000, borrowed: 0, available: 3000 },
  },
};
export const Idle: Story = {
  args: { figures: { guaranteed: 4096, maximum: 8192, reserved: 0, borrowed: 0, available: 8192 } },
};
export const AtMaximum: Story = {
  args: { figures: { guaranteed: 4096, maximum: 8192, reserved: 8192, borrowed: 4096, available: 0 } },
};
export const OverReserved: Story = {
  args: { figures: { guaranteed: 2048, maximum: 4096, reserved: 6144, borrowed: 4096, available: 0 } },
};
export const NoLimits: Story = {
  args: { figures: { guaranteed: 0, maximum: 0, reserved: 0, borrowed: 0, available: 0 } },
};
export const Unavailable: Story = {
  args: { figures: { guaranteed: 4096, maximum: 8192, reserved: null, borrowed: null, available: null } },
};
