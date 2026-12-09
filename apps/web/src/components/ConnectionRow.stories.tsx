import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { connectionShowcase } from '@/mocks/dto/connections';
import { providerFixtures } from '@/mocks/dto/providers';
import styles from './ConnectionRow.module.css';
import { ConnectionRow } from './ConnectionRow';

const [github, , jira] = providerFixtures;
if (!github || !jira) throw new Error('provider fixtures lost GitHub or Jira');
const { githubWorking, jiraWorking, jiraNeedsReconnect, trelloUnavailable } = connectionShowcase;

const meta = {
  title: 'Components/ConnectionRow',
  component: ConnectionRow,
  args: { connection: githubWorking, provider: github, canManage: true, onReconnect: fn() },
  decorators: [
    (S) => (
      <ul className={styles.list} style={{ maxWidth: 880 }}>
        <S />
      </ul>
    ),
  ],
} satisfies Meta<typeof ConnectionRow>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Working: Story = {};
/** A connection made as a person: "API token, as kim.hale@harborlabs.dev". */
export const WorkingAsPerson: Story = { args: { connection: jiraWorking, provider: jira } };
/** A viewer who may read mappings gets "Provider users" in the row menu of a working connection. */
export const WorkingProviderUsers: Story = { args: { onProviderUsers: fn() } };
export const NeedsReconnect: Story = { args: { connection: jiraNeedsReconnect, provider: jira } };
/** Without the permission to manage connections the row still says what is wrong, with no button. */
export const NeedsReconnectReadOnly: Story = {
  args: { connection: jiraNeedsReconnect, provider: jira, canManage: false },
};
/** Its plugin is not installed: nothing to reconnect with. */
export const Unavailable: Story = { args: { connection: trelloUnavailable, provider: null } };

/** The two connection-level webhook lines: the app delivers them, or webhooks are off with the reason. */
export const OrgConnectionsWebhook: Story = {
  render: (args) => (
    <>
      <ConnectionRow {...args} webhook={{ delivery: 'app_level', available: true, reason: null }} />
      <ConnectionRow {...args} webhook={{ delivery: 'per_target', available: false, reason: 'secret_missing' }} />
    </>
  ),
};
