import type { ComponentType } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn, userEvent, within } from 'storybook/test';
import { connectionShowcase, projectConnectionItems } from '../mocks/dto/connections';
import { providerFixtures } from '../mocks/dto/providers';
import styles from './ConnectionRow.module.css';
import { ConnectionRow } from './ConnectionRow';

const [github, , jira] = providerFixtures;
if (!github || !jira) throw new Error('provider fixtures lost GitHub or Jira');
const { githubWorking, jiraWorking, jiraNeedsReconnect, trelloUnavailable } = connectionShowcase;

const meta = {
  title: 'Next/credential-broker/Components/ConnectionRow',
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

/** Its plugin is disabled: "Unavailable", no Reconnect, the saved settings stay (BR-18). */
export const PluginDisabled: Story = { args: { pluginDisabled: true, onDisconnect: fn() } };

/** The connection-level webhook line: webhooks are off when the provider cannot send them. */
export const OrgConnectionsWebhook: Story = {
  render: (args) => (
    <>
      <ConnectionRow
        {...args}
        webhook={{ available: true, configured: true, configuredAt: '2026-12-10T09:00:00.000Z' }}
      />
      <ConnectionRow {...args} webhook={{ available: false, configured: false, configuredAt: null }} />
    </>
  ),
};

const {
  githubBoth,
  githubRepositoryOnly,
  jiraBoardOnly,
  githubNotUsed,
  githubNeedsReconnect,
  trelloUnavailable: trelloItem,
} = projectConnectionItems;
const projectArgs = {
  canManage: true,
  onReconnect: fn(),
  onDisconnect: fn(),
  onProviderUsers: fn(),
  onConfigureWebhook: fn(),
  mappingCount: 3,
};

/** A project's connection serving the repository and the board, with the plugin's display values. */
export const WithDisplayValues: Story = { args: { ...projectArgs, connection: githubBoth, provider: github } };
/** No display values: nothing extra is drawn. */
export const WithoutDisplayValues: Story = { args: { ...projectArgs, connection: jiraBoardOnly, provider: jira } };
export const UsedForRepository: Story = {
  args: { ...projectArgs, connection: githubRepositoryOnly, provider: github },
};
export const UsedForBoard: Story = { args: { ...projectArgs, connection: jiraBoardOnly, provider: jira } };
export const NotUsed: Story = { args: { ...projectArgs, connection: githubNotUsed, provider: github } };
/** BR-36: a new connection has no people mapped. */
export const NoPeopleMapped: Story = {
  args: { ...projectArgs, connection: githubBoth, provider: github, mappingCount: 0 },
};
export const ProjectNeedsReconnect: Story = {
  args: { ...projectArgs, connection: githubNeedsReconnect, provider: github },
};
/** The provider did not answer: "{provider} did not answer. Agent Desk will check again." */
export const ProjectUnavailable: Story = { args: { ...projectArgs, connection: trelloItem, provider: null } };
const roomForMenu = [
  (S: ComponentType) => (
    <>
      <S />
      <li aria-hidden style={{ listStyle: 'none', minHeight: 220 }} />
    </>
  ),
];
const openMenu = async ({ canvasElement }: { canvasElement: HTMLElement }) => {
  await userEvent.click(within(canvasElement).getByRole('button', { name: 'Actions for GitHub connection' }));
};

/** The row menu: Reconnect, Provider users, Configure webhook, Disconnect (BR-2). */
export const MenuOpen: Story = {
  args: { ...projectArgs, connection: githubBoth, provider: github },
  decorators: roomForMenu,
  play: openMenu,
};
/** BR-6: without the permission to create connections there is no Configure webhook (nor Reconnect or Disconnect). */
export const MenuOpenWithoutManage: Story = {
  args: { ...projectArgs, canManage: false, connection: githubBoth, provider: github },
  decorators: roomForMenu,
  play: openMenu,
};

/** The plugin sends logo path data: the row draws the logo in the tile. */
export const WithLogo: Story = { args: { connection: githubWorking, provider: github } };
/** No logo (the plugin sends none): initials in the same tile. */
export const WithoutLogo: Story = {
  args: { connection: jiraWorking, provider: { ...(jira ?? github), logo: null } },
};

/** In the mixed Connections list every row carries its type chips: Repository, Board, or both. */
export const WithTypeChips: Story = { args: { typeLabels: ['Repository', 'Board'] } };

// Credential broker: a connection made with a personal access token, on a deployment whose runs can't use one.
const { gitlabPersonalWorking } = projectConnectionItems;
const gitlab = providerFixtures[1];
if (!gitlab) throw new Error('provider fixtures lost GitLab');
/** "Runs can't use this" (err) under its normal health; the reason in the tooltip and sr text. */
export const RunsCannotUse: Story = {
  args: { ...projectArgs, connection: gitlabPersonalWorking, provider: gitlab, runsRefused: true },
};
/** The plugin is disabled as well: the existing "Unavailable" wins, no marker. */
export const RunsCannotUsePluginDisabled: Story = {
  args: { ...projectArgs, connection: gitlabPersonalWorking, provider: gitlab, runsRefused: true, pluginDisabled: true },
};
