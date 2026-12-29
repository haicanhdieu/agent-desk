import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, within } from 'storybook/test';
import { PlaceholderList } from './PlaceholderList';

const meta = {
  title: 'Next/trigger-type-prompts/Components/PlaceholderList',
  component: PlaceholderList,
  args: { missing: [], onInsert: () => {} },
  decorators: [
    (S) => (
      <div style={{ maxWidth: 480 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof PlaceholderList>;
export default meta;
type Story = StoryObj<typeof meta>;

export const AllPresent: Story = {
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getAllByText('present')).toHaveLength(3);
  },
};

export const SomeMissing: Story = {
  args: { missing: ['{{ticket_url}}', '{{user_args}}'] },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getAllByText('missing')).toHaveLength(2);
    await expect(c.getAllByText('present')).toHaveLength(1);
  },
};

export const Scheduled: Story = {
  args: { type: 'schedule' },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getAllByRole('listitem')).toHaveLength(1);
    await expect(c.getByText('{{repository}}')).toBeVisible();
  },
};
