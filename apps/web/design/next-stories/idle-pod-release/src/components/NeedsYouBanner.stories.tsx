import type { Meta, StoryObj } from '@storybook/react-vite';
import { prStateTickets, runs } from '../mocks';
import { NeedsYouBanner } from '@/components/NeedsYouBanner';

const run62 = runs.find((r) => r.id === 62);
if (!run62) throw new Error('mock run 62 is missing');
const ticket62 = run62.ticket;
if (!ticket62) throw new Error('mock run 62 has no ticket');

const meta = {
  title: 'Next/idle-pod-release/Components/NeedsYouBanner',
  component: NeedsYouBanner,
  args: { onFinish: () => undefined },
  decorators: [
    (S) => (
      <div style={{ width: 1100 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof NeedsYouBanner>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: {
    run: run62,
    askedAgo: '3 minutes ago',
    href: '#',
    slotNote:
      'It holds one of your 2 slots, so Run 63 is waiting. It ends on its own after 30 minutes with nobody attached.',
  },
};

/** A viewer, or a member on someone else's run: no Finish run button. */
export const ReadOnly: Story = { args: { ...Default.args, onFinish: undefined } };

/** No valid ticket URL: the ticket number is plain text, not a link. */
export const NoTicketLink: Story = {
  args: {
    ...Default.args,
    run: { ...run62, ticket: { ...ticket62, href: '' } },
  },
};

/** The ticket is a merged PR: the PR glyph is purple, the text stays plain. */
export const OnMergedPr: Story = {
  args: {
    ...Default.args,
    run: { ...run62, ticket: prStateTickets.merged },
  },
};
