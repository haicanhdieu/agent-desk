import type { Meta, StoryObj } from '@storybook/react-vite';
import { userEvent, within } from 'storybook/test';
import { CopyValue } from './CopyValue';

const meta = {
  title: 'Components/CopyValue',
  component: CopyValue,
  parameters: { layout: 'padded' },
  decorators: [
    (S) => (
      <div style={{ maxWidth: 460 }}>
        <S />
      </div>
    ),
  ],
  args: { label: 'Webhook URL', value: 'https://desk.example.test/webhooks/github/o1/c1' },
} satisfies Meta<typeof CopyValue>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
/** A long value wraps instead of widening the page. */
export const LongValue: Story = {
  args: { label: 'Events to subscribe to', value: `Issue comments, ${'pull request review comments, '.repeat(6)}done` },
};
/** After a copy the status says "Copied" (or how to copy by hand when the clipboard refuses). */
export const Copied: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Copy Webhook URL' }));
  },
};
