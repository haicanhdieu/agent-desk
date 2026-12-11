import type { Meta, StoryObj } from '@storybook/react-vite';
import { userEvent, within } from 'storybook/test';
import { InfoTip } from './InfoTip';

const meta = {
  title: 'Components/InfoTip',
  component: InfoTip,
  parameters: { layout: 'padded' },
  decorators: [
    (S) => (
      <div style={{ minHeight: 140, padding: 16 }}>
        <span>Webhook </span>
        <S />
      </div>
    ),
  ],
  args: {
    label: 'Why is Webhook off?',
    children:
      "Webhook is not ready. Configure it from the connection's menu on the Connections page: Configure webhook.",
  },
} satisfies Meta<typeof InfoTip>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Closed: Story = {};
/** Opens on click, Enter, Space, hover and focus; Escape closes it and focus stays on the button. */
export const Open: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Why is Webhook off?' }));
  },
};
/** A tip that holds a link: it stays open while the pointer or keyboard focus is on the link. */
export const WithLink: Story = {
  args: {
    children: (
      <span>
        Webhook is not ready. <a href="https://docs.example.test/webhooks">Setup guide</a>
      </span>
    ),
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Why is Webhook off?' }));
  },
};
