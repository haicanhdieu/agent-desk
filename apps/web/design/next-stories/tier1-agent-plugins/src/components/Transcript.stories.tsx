import type { Meta, StoryObj } from '@storybook/react-vite';
import { cliTranscriptFixtures, transcriptFixtures, type CliTranscript } from '../mocks';
import { Transcript, type TranscriptProps } from '@/components/Transcript';
import { TranscriptThread } from '@/components/TranscriptThread';

const meta = {
  title: 'Next/tier1-agent-plugins/Components/Transcript',
  component: Transcript,
  parameters: { layout: 'fullscreen' },
  decorators: [
    (Story) => (
      <div style={{ display: 'flex', flexDirection: 'column', height: 560 }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof Transcript>;
export default meta;
type Story = StoryObj<typeof meta>;

/** An agent's look with its subagents' threads behind their calls. */
const cli = ({ look, items, subagents }: CliTranscript): TranscriptProps => ({
  state: 'ready',
  items,
  ...(look && { look }),
  renderSubagent: (call) => <TranscriptThread state="ready" items={subagents[call] ?? []} {...(look && { look })} />,
});

export const Claude: Story = { args: cli(cliTranscriptFixtures.claude) };
export const Codex: Story = { args: cli(cliTranscriptFixtures.codex) };
export const OpenCode: Story = { args: cli(cliTranscriptFixtures.opencode) };
export const GeminiCli: Story = { args: cli(cliTranscriptFixtures.gemini) };
export const GitHubCopilotCli: Story = { args: cli(cliTranscriptFixtures.copilot) };
/** Saved before outputs and subagents were: notices and commands still read as the CLI prints them. */
export const OldRun: Story = { args: cli(cliTranscriptFixtures.old) };
/** An agent whose manifest gives no look. */
export const Default: Story = { args: { state: 'ready', items: transcriptFixtures.default } };
export const Long: Story = { args: { state: 'ready', items: transcriptFixtures.long, hasEarlier: true } };
export const Truncated: Story = { args: { state: 'ready', items: transcriptFixtures.truncated } };
export const ToolSteps: Story = { args: { state: 'ready', items: transcriptFixtures.toolSteps } };
export const Notices: Story = { args: { state: 'ready', items: transcriptFixtures.notices } };
export const Markdown: Story = { args: { state: 'ready', items: transcriptFixtures.markdown } };
export const Loading: Story = { args: { state: 'loading', items: [] } };
export const Error: Story = { args: { state: 'error', items: [], requestId: '01JDK8Q3V2' } };
export const ErrorNoRequestId: Story = { args: { state: 'error', items: [] } };
export const Empty: Story = { args: { state: 'ready', items: [] } };
