import type { Meta, StoryObj } from '@storybook/react-vite';
import { CurrentTaskChip } from './CurrentTaskChip';

const meta = {
  title: 'Next/run-agent-activity/Components/CurrentTaskChip',
  component: CurrentTaskChip,
  args: { lead: 'Working on', text: 'Add the CSV export endpoint', source: 'declared' },
} satisfies Meta<typeof CurrentTaskChip>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Declared: Story = {};
export const Delegated: Story = {
  args: { text: 'Review the billing migration, Check the invoice totals', source: 'delegated' },
};
export const Observed: Story = { args: { text: 'Edit src/billing/export.ts', source: 'observed' } };
export const IdleWithHelper: Story = { args: { lead: 'Still on', text: 'Review the billing migration', source: 'delegated' } };
export const LongText: Story = {
  args: {
    text: 'Rewrite every invoice export path so that the CSV, the PDF and the e-mailed statement all read the same totals from one place and agree to the cent',
    source: 'declared',
  },
};
