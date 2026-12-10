import type { Meta, StoryObj } from '@storybook/react-vite';
import { providerFixtures } from '@/mocks/dto/providers';
import { ProjectNotices } from './ProjectNotices';

const pick = (id: string) => {
  const found = providerFixtures.find((p) => p.id === id);
  if (!found) throw new Error(`no provider fixture ${id}`);
  return found;
};

const meta = {
  title: 'Components/ProjectNotices',
  component: ProjectNotices,
  args: { needsReconnect: [], unavailable: [] },
  decorators: [
    (S) => (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 960 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof ProjectNotices>;
export default meta;
type Story = StoryObj<typeof meta>;

export const NeedsReconnect: Story = {
  args: { needsReconnect: [pick('jira')], connectionsHref: '/o/harbor-labs/p/invoicer/desk/connections' },
};
/** A person who may not connect tools: the same message, no action. */
export const NeedsReconnectNoAction: Story = { args: { needsReconnect: [pick('jira')] } };
export const Unavailable: Story = { args: { unavailable: [pick('trello')] } };
/** The project's board connection was removed: an admin can go to Connections. */
export const Missing: Story = {
  args: {
    missing: [{ provider: pick('jira'), kind: 'board' }],
    connectionsHref: '/o/harbor-labs/p/invoicer/desk/connections',
  },
};
/** A person who may not connect tools: the same message, no action. */
export const MissingNoAction: Story = { args: { missing: [{ provider: pick('github'), kind: 'repository' }] } };
export const Both: Story = {
  args: {
    needsReconnect: [pick('github')],
    unavailable: [pick('jira')],
    connectionsHref: '/o/harbor-labs/p/invoicer/desk/connections',
  },
};

const connectionsHref = '/o/harbor-labs/p/invoicer/desk/connections';
/** No repository: runs cannot start. An admin can open Connections. */
export const NoRepository: Story = { args: { notices: ['no_repository'], connectionsHref } };
/** No board: no tickets are picked up. */
export const NoBoard: Story = { args: { notices: ['no_board'], connectionsHref } };
/** The repository's Git access stopped working. */
export const GitAccess: Story = { args: { notices: ['git_access'], connectionsHref } };
/** A member or viewer: the notice text, no link, and who to ask. */
export const MemberNoLinkAskAnAdmin: Story = { args: { notices: ['no_repository', 'git_access'] } };
export const NoBoardMember: Story = { args: { notices: ['no_board'] } };
