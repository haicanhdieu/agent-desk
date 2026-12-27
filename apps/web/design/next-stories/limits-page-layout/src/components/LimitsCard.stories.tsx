import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { LimitsCard } from './LimitsCard';

const meta = {
  title: 'Next/limits-page-layout/Components/LimitsCard',
  component: LimitsCard,
  args: {
    title: 'New runs',
    description: 'what a ticket may start',
    rows: [{ label: 'Runs per ticket', value: 'At most 5', detail: 'Further commands on that ticket are ignored.' }],
    onEdit: fn(),
  },
} satisfies Meta<typeof LimitsCard>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Ready: Story = {};
export const ReadOnly: Story = { args: { onEdit: undefined } };
export const Highlighted: Story = { args: { highlighted: true } };
export const WithFootnote: Story = { args: { footnote: 'Failed, cancelled and timed out runs keep no session.' } };
