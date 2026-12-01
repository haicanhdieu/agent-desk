import type { Meta, StoryObj } from '@storybook/react-vite';
import { CapacityNote } from './CapacityNote';

const meta = {
  title: 'Components/CapacityNote',
  component: CapacityNote,
  args: { kind: 'applies' },
} satisfies Meta<typeof CapacityNote>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Applies: Story = {};
export const Reserved: Story = { args: { kind: 'reserved' } };
