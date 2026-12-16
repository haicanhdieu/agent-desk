import { useState, type ComponentProps } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { Banner, Icon } from '@/ds';
import { agentRowViews } from '@/mocks';
import { projectConnectionItems } from '@/mocks/dto/connections';
import { providerFixtures } from '@/mocks/dto/providers';
import { PLUGIN_KINDS, ProjectPluginList, type PluginKind } from './ProjectPluginList';

const { githubRepositoryOnly, githubBoth, jiraBoardOnly } = projectConnectionItems;
const agents = agentRowViews.slice(0, 2);
const all = new Set<PluginKind>(PLUGIN_KINDS);

const meta = {
  title: 'Components/ProjectPluginList',
  component: ProjectPluginList,
  parameters: { layout: 'fullscreen' },
  args: {
    state: 'ready',
    agents,
    connections: [jiraBoardOnly, githubBoth, githubRepositoryOnly],
    providers: providerFixtures,
    kinds: all,
    onToggleKind: fn(),
    canAdd: true,
    onAdd: fn(),
    canManageAgents: true,
    canManageConnections: true,
    canMapUsers: true,
    onEditAgent: fn(),
    onTestAgent: fn(),
    onSetDefaultAgent: fn(),
    onDeleteAgent: fn(),
    onReconnect: fn(),
    onDisconnect: fn(),
    providerUsersHref: (id: string) => `/o/harbor-labs/p/invoicer-api/desk/connections/${id}/people`,
    onRetry: fn(),
  },
  decorators: [
    (S) => (
      <div style={{ display: 'flex', flexDirection: 'column', height: 640, padding: 24 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof ProjectPluginList>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Mixed: agents first, then repositories, then boards, whatever the API order (jira was first in the data). */
export const Mixed: Story = {};

/** The project's setup warning sits first in the Connectors list, above the rows, and scrolls with them. */
export const WithSetupWarning: Story = {
  args: {
    banner: (
      <Banner tone="warn" icon={<Icon name="warning" size={16} />} title="Workspace setup needs attention" centered>
        The last workspace test failed.
      </Banner>
    ),
  },
};
function Toggling(args: ComponentProps<typeof ProjectPluginList>) {
  const [kinds, setKinds] = useState<ReadonlySet<PluginKind>>(all);
  return (
    <ProjectPluginList
      {...args}
      kinds={kinds}
      onToggleKind={(k) =>
        setKinds((prev) => {
          const next = new Set(prev);
          if (!next.delete(k)) next.add(k);
          return next;
        })
      }
    />
  );
}
/** The chips toggle for real: the last kind that is on stays on. */
export const Interactive: Story = { render: (args) => <Toggling {...args} /> };
/** Several kinds on together: Agent and Board show their rows combined, agents first. */
export const AgentAndBoard: Story = { args: { kinds: new Set<PluginKind>(['agent', 'board']) } };
export const RepositoryAndBoard: Story = { args: { kinds: new Set<PluginKind>(['repo', 'board']) } };
export const AgentOnly: Story = { args: { kinds: new Set<PluginKind>(['agent']) } };
export const RepositoryOnly: Story = { args: { kinds: new Set<PluginKind>(['repo']) } };
/** A repository-and-board connection stays while either of its kinds is on. */
export const BoardOnly: Story = { args: { kinds: new Set<PluginKind>(['board']) } };
export const Loading: Story = { args: { state: 'loading' } };
export const Empty: Story = { args: { agents: [], connections: [] } };
export const EmptyReadOnly: Story = { args: { agents: [], connections: [], canAdd: false } };
/** Filtered to one kind with no rows of it: the filter stays. */
export const EmptyAfterFilter: Story = { args: { agents: [], kinds: new Set<PluginKind>(['agent']) } };
export const AgentsFailed: Story = { args: { agents: undefined, failed: 'agents', requestId: 'req_01JD7Q3M8V2K' } };
export const ConnectionsFailed: Story = { args: { connections: [], failed: 'connections' } };
export const BothFailed: Story = { args: { state: 'error', requestId: 'req_01JD7Q3M8V2K' } };
/** A member or viewer without `agent:read`: no agent rows and no Agent chip. */
export const NoAgentAccess: Story = {
  args: { agents: undefined, canManageAgents: false, canManageConnections: false },
};
/** An agent whose plugin is turned off reads Unavailable and offers View only. */
export const AgentUnavailable: Story = { args: { unavailableAgentIds: new Set(agents.slice(0, 1).map((a) => a.id)) } };
