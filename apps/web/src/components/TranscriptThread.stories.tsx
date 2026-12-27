import type { Meta, StoryObj } from '@storybook/react-vite';
import { cliTranscriptFixtures } from '@/mocks';
import { TranscriptThread } from './TranscriptThread';

const subagent = Object.values(cliTranscriptFixtures.claude.subagents)[0] ?? [];
const { look } = cliTranscriptFixtures.claude;

const meta = {
  title: 'Components/TranscriptThread',
  component: TranscriptThread,
  args: { state: 'ready', items: subagent, ...(look && { look }) },
  decorators: [
    (Story) => (
      <div style={{ padding: 16, background: 'var(--term)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof TranscriptThread>;
export default meta;
type Story = StoryObj<typeof meta>;

/** What a subagent said and did, as it opens under its call. */
export const Subagent: Story = {};
export const MoreAbove: Story = { args: { hasEarlier: true } };
export const Loading: Story = { args: { state: 'loading', items: [] } };
export const Error: Story = { args: { state: 'error', items: [], requestId: '01JDK8Q3V2' } };
export const Empty: Story = { args: { items: [] } };
