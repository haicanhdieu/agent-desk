import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { AllocationForm } from './AllocationForm';

const meta = {
  title: 'Components/AllocationForm',
  component: AllocationForm,
  args: {
    value: { cpu: { guaranteed: 2000, maximum: 4000 }, memory: { guaranteed: 4096, maximum: 8192 } },
    readOnly: false,
    errors: {},
    onChange: fn(),
  },
  decorators: [
    (S) => (
      <div style={{ maxWidth: 560 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof AllocationForm>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ReadOnly: Story = { args: { readOnly: true } };
export const NoLimits: Story = {
  args: { value: { cpu: { guaranteed: 0, maximum: 0 }, memory: { guaranteed: 0, maximum: 0 } } },
};
export const FieldErrors: Story = {
  args: {
    value: { cpu: { guaranteed: 6000, maximum: 4000 }, memory: { guaranteed: 4096, maximum: 40960 } },
    errors: {
      cpuGuaranteed: 'Guaranteed is larger than Maximum',
      memoryMaximum: "Maximum is larger than this organization's maximum",
    },
  },
};
