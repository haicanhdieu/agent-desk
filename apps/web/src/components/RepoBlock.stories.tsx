import type { Meta, StoryObj } from '@storybook/react-vite';
import { RepoBlock } from './RepoBlock';

const meta = {
  title: 'Components/RepoBlock',
  component: RepoBlock,
  args: { owner: 'harbor-labs', name: 'invoicer-api', branch: 'main', repoUrl: 'https://example.com/repo' },
} satisfies Meta<typeof RepoBlock>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Ok: Story = { args: { status: { tone: 'ok', text: 'Connected' } } };
export const Warning: Story = { args: { status: { tone: 'warn', text: 'Webhooks silent' } } };
export const Error: Story = { args: { status: { tone: 'err', text: 'Polling failed' } } };
export const NoBranch: Story = { args: { branch: null } };

const jiraBoard = { provider: 'Jira', account: 'harbor-labs.atlassian.net', name: 'ACME', health: 'working' } as const;

/** The project's board under its repository, each side with its own health. */
export const WithBoard: Story = { args: { status: { tone: 'ok', text: 'Connected' }, board: jiraBoard } };
/** The board is the code host's own issues, so its name is a link that opens in a new tab. */
export const BoardLinked: Story = {
  args: {
    status: { tone: 'ok', text: 'Connected' },
    board: { ...jiraBoard, provider: 'GitHub', url: 'https://example.com/issues' },
  },
};
export const BoardNeedsReconnect: Story = {
  args: { status: { tone: 'ok', text: 'Connected' }, board: { ...jiraBoard, health: 'needs_reconnect' } },
};
/** Only the board's plugin is removed: the repository side still reads Connected. */
export const BoardUnavailable: Story = {
  args: { status: { tone: 'ok', text: 'Connected' }, board: { ...jiraBoard, health: 'unavailable' } },
};
/** Only the repository's plugin is removed: the board side still reads Connected. */
export const RepoUnavailable: Story = {
  args: { status: { tone: 'off', text: 'Unavailable' }, board: jiraBoard },
};
