import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { formatCores } from '@/features/resources/format';
import { RangeSlider, type RangeSliderProps } from './RangeSlider';

const format = (v: number) => `${formatCores(v)} CPU`;

function Controlled(args: RangeSliderProps) {
  const [value, setValue] = useState({ guaranteed: args.guaranteed, maximum: args.maximum });
  return <RangeSlider {...args} {...value} onChange={setValue} />;
}

const meta = {
  title: 'Components/RangeSlider',
  component: RangeSlider,
  render: (args) => <Controlled {...args} />,
  decorators: [(Story) => <div style={{ width: 520, maxWidth: '100%' }}>{Story()}</div>],
  args: {
    title: 'CPU',
    labels: { guaranteed: 'invoicer-api Guaranteed CPU (cores)', maximum: 'invoicer-api Maximum CPU (cores)' },
    ceiling: 16000,
    step: 250,
    guaranteeLeft: 8000,
    guaranteed: 2000,
    maximum: 6000,
    format,
    usage: { running: 1500, borrowed: 0 },
    onChange: () => undefined,
  },
} satisfies Meta<typeof RangeSlider>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const AtGuaranteeCap: Story = { args: { guaranteeLeft: 2000 } };
export const ZeroLimits: Story = { args: { guaranteed: 0, maximum: 0 } };
export const Borrowing: Story = { args: { usage: { running: 4000, borrowed: 2000 } } };
export const UsageUnavailable: Story = { args: { usage: null } };
export const ReadOnly: Story = { args: { readOnly: true } };
export const Disabled: Story = { args: { disabled: true } };
export const WithError: Story = { args: { errors: { maximum: 'Maximum is larger than the platform capacity' } } };
export const Phone: Story = { decorators: [(Story) => <div style={{ width: 360 }}>{Story()}</div>] };
