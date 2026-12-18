import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { RunnerSizeFields } from './RunnerSizeFields';

const meta = {
  title: 'Next/runners/Components/RunnerSizeFields',
  component: RunnerSizeFields,
  args: {
    value: { cpuMillicores: 1000, memoryMiB: 2048 },
    maximum: { cpuMillicores: 4000, memoryMiB: 8192 },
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
} satisfies Meta<typeof RunnerSizeFields>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ReadOnly: Story = { args: { readOnly: true } };
export const NoLimitsSet: Story = { args: { maximum: { cpuMillicores: 0, memoryMiB: 0 } } };
export const FieldErrors: Story = {
  args: {
    value: { cpuMillicores: 5000, memoryMiB: 9216 },
    errors: {
      cpu: "Runner size is larger than this project's maximum",
      memory: "Runner size is larger than this project's maximum",
    },
  },
};
export const AboveMaximum: Story = { args: { value: { cpuMillicores: 5000, memoryMiB: 2048 } } };
/** The reader may not see the project maximum (no `project:update`): no Runs at once and no above-maximum banner. */
export const MaximumUnknown: Story = {
  args: { maximum: null, readOnly: true, value: { cpuMillicores: 5000, memoryMiB: 2048 } },
};
