import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { connectionShowcase, projectConnectionItems } from '@/mocks/dto/connections';
import { providerFixtures } from '../mocks/dto/providers';
import { ConnectionList } from './ConnectionList';

const { githubRepositoryOnly, jiraBoardOnly } = projectConnectionItems;
const jiraNeedsReconnect = { ...connectionShowcase.jiraNeedsReconnect, usedBy: { code: false, board: true } };

const meta = {
  title: 'Next/connector-page-redesign/Components/ConnectionList',
  component: ConnectionList,
  parameters: { layout: 'fullscreen' },
  args: {
    state: 'ready',
    connections: [githubRepositoryOnly, jiraNeedsReconnect],
    providers: providerFixtures,
    canManage: true,
    canMapUsers: true,
    onAdd: fn(),
    onReconnect: fn(),
    onDisconnect: fn(),
    providerUsersHref: (id: string) => `/o/harbor-labs/p/invoicer-api/desk/connections/${id}/people`,
    onRetry: fn(),
  },
  decorators: [
    (S) => (
      <div style={{ display: 'flex', flexDirection: 'column', height: 520, padding: 24, maxWidth: 960 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof ConnectionList>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Rows with the plugin's logo (GitHub, GitLab, Jira and Trello send path data), health and row actions, and Add connection. */
export const Ready: Story = { args: { connections: [githubRepositoryOnly, jiraBoardOnly] } };
export const Loading: Story = { args: { state: 'loading' } };
/** No connections: the empty state carries Add connection as well as the list head. */
export const Empty: Story = { args: { connections: [] } };
/** No connections and no `connection:create`: the empty state, no action. */
export const EmptyReadOnly: Story = { args: { connections: [], canManage: false } };
/** The load failed: the error with Retry and the request id, no Add connection. */
export const LoadError: Story = { args: { state: 'error', requestId: 'req_01JD7Q3M8V2K' } };
/** A member or viewer: the rows with logos, no Add connection and no row actions. */
export const ReadOnly: Story = { args: { canManage: false, canMapUsers: false } };
/** The plugin of a connection is no longer installed: initials in the same tile. */
export const PluginRemoved: Story = {
  args: { connections: [githubRepositoryOnly, projectConnectionItems.trelloUnavailable], providers: [] },
};
