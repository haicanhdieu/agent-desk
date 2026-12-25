import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { projectBoardLists, projectRepoLists } from '@/mocks/dto/boards';
import { projectConnectionItems } from '@/mocks/dto/connections';
import { providerFixtures } from '@/mocks/dto/providers';
import { SidePicker } from './SidePicker';

const { githubBoth, jiraBoardOnly, githubNeedsReconnect, githubNotUsed, trelloUnavailable } = projectConnectionItems;
const connections = [githubBoth, jiraBoardOnly, githubNotUsed, githubNeedsReconnect, trelloUnavailable];

const repoItems = (projectRepoLists[githubBoth.id] ?? []).map((r) => ({ path: r.repoPath, label: r.repoPath }));
const boardItems = (projectBoardLists[jiraBoardOnly.id] ?? []).map((b) => ({ path: b.path, label: b.name }));

const meta = {
  title: 'Next/repository-board-redesign/Components/SidePicker',
  component: SidePicker,
  args: {
    side: 'code',
    connections,
    providers: providerFixtures,
    value: { connectionId: githubBoth.id, path: null },
    items: { state: 'ready', list: repoItems },
    onConnectionChange: fn(),
    onPathChange: fn(),
  },
  decorators: [
    (S) => (
      <div style={{ maxWidth: 560 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof SidePicker>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Ready: Story = {};
export const Selected: Story = {
  args: { value: { connectionId: githubBoth.id, path: 'harbor-labs/invoicer-web' } },
};
export const Loading: Story = { args: { items: { state: 'loading', list: [] } } };
export const ErrorState: Story = { args: { items: { state: 'error', list: [] } } };
export const Empty: Story = {
  args: { value: { connectionId: githubNotUsed.id, path: null }, items: { state: 'ready', list: [] } },
};
export const EmptyBoards: Story = {
  args: {
    side: 'board',
    value: { connectionId: githubNotUsed.id, path: null },
    items: { state: 'ready', list: [] },
  },
};
export const Boards: Story = {
  args: {
    side: 'board',
    value: { connectionId: jiraBoardOnly.id, path: null },
    items: { state: 'ready', list: boardItems },
  },
};
export const NeedsReconnect: Story = {
  args: { value: { connectionId: githubNeedsReconnect.id, path: null }, items: { state: 'idle', list: [] } },
};
export const Unavailable: Story = {
  args: {
    side: 'board',
    value: { connectionId: trelloUnavailable.id, path: null },
    items: { state: 'idle', list: [] },
  },
};
