import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { EffortPicker, type EffortPickerProps } from './EffortPicker';

/** Controlled wrapper so the stories react to picks. */
function Stateful(props: EffortPickerProps) {
  const [value, setValue] = useState<string | null>(props.value);
  return <EffortPicker {...props} value={value} onChange={setValue} />;
}

const meta = {
  title: 'Components/EffortPicker',
  component: EffortPicker,
  render: (args) => <Stateful {...args} />,
  args: {
    levels: ['low', 'medium', 'high', 'xhigh', 'max'],
    value: null,
    onChange: () => undefined,
    help: "Default leaves the agent's own effort setting.",
  },
  decorators: [
    (S) => (
      <div style={{ width: 420 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof EffortPicker>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Chosen: Story = { args: { value: 'high' } };
/** An agent with no effort setting (OpenCode): the field is not rendered. */
export const Unsupported: Story = { args: { levels: [] } };
export const WithError: Story = {
  args: { value: 'max', error: 'This agent does not support effort max. Pick another level.' },
};
