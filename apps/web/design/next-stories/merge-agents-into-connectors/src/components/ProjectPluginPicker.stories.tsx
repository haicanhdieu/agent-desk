import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { agentPluginDtos } from '@/mocks/dto/plugins';
import { providerFixtures } from '@/mocks/dto/providers';
import { ProjectPluginPicker } from './ProjectPluginPicker';

const connectors = ['github', 'gitlab', 'jira', 'trello'].flatMap((id) => providerFixtures.filter((p) => p.id === id));

const meta = {
  title: 'Next/merge-agents-into-connectors/Components/ProjectPluginPicker',
  component: ProjectPluginPicker,
  args: {
    state: 'ready',
    agents: agentPluginDtos,
    connectors,
    canAddAgent: true,
    canAddConnector: true,
    onChange: fn(),
    onRetry: fn(),
  },
  decorators: [
    (S) => (
      <div style={{ width: 520, padding: 16 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof ProjectPluginPicker>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Every enabled plugin of every type, agents first; no login plugin. */
export const AllTypes: Story = {};
export const AgentSelected: Story = { args: { value: { kind: 'agent', id: 'claude' } } };
export const Loading: Story = { args: { state: 'loading' } };
export const Failed: Story = { args: { state: 'error' } };
/** No plugin is enabled for the org. */
export const NoneEnabled: Story = { args: { agents: [], connectors: [] } };
/** `connection:create` only: agent plugins are left out. */
export const ConnectorsOnly: Story = { args: { canAddAgent: false } };
/** `agent:update` only: connector plugins are left out. */
export const AgentsOnly: Story = { args: { canAddConnector: false } };
/** Only one type is enabled for the org: the choices hold that type. */
export const OneTypeEnabled: Story = { args: { connectors: [] } };
