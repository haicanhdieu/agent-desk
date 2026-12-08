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
  args: { needsReconnect: [], unavailable: [], unlinked: [] },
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
  args: { needsReconnect: [pick('jira')], connectionsHref: '/o/harbor-labs/settings/connections' },
};
/** A person who may not connect tools: the same message, no action. */
export const NeedsReconnectNoAction: Story = { args: { needsReconnect: [pick('jira')] } };
export const Unavailable: Story = { args: { unavailable: [pick('trello')] } };
/** The project's board connection was removed: an admin can go to Connections. */
export const Missing: Story = {
  args: {
    missing: [{ provider: pick('jira'), kind: 'board' }],
    connectionsHref: '/o/harbor-labs/settings/connections',
  },
};
/** A person who may not connect tools: the same message, no action. */
export const MissingNoAction: Story = { args: { missing: [{ provider: pick('github'), kind: 'repository' }] } };
export const Both: Story = {
  args: {
    needsReconnect: [pick('github')],
    unavailable: [pick('jira')],
    connectionsHref: '/o/harbor-labs/settings/connections',
  },
};
