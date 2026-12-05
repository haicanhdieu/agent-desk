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
/** The person has no linked account at the board's provider: Link goes to their profile. */
export const Unlinked: Story = { args: { unlinked: [pick('jira')], projectName: 'invoicer-api' } };
/** A project whose board and code host differ: one notice per provider the person has not linked. */
export const UnlinkedMixed: Story = {
  args: { unlinked: [pick('jira'), pick('gitlab')], projectName: 'invoicer-api' },
};
export const Both: Story = {
  args: {
    needsReconnect: [pick('github')],
    unavailable: [pick('jira')],
    connectionsHref: '/o/harbor-labs/settings/connections',
  },
};
