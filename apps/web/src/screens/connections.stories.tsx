import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import type { ProviderDto } from '@agentdesk/contracts';
import { ConnectDialog, type ConnectDialogProps } from '@/components/ConnectDialog';
import type { SubNavProps } from '@/components/SubNav';
import { orgMenuFixtures, user } from '@/mocks';
import { connectionShowcase } from '@/mocks/dto/connections';
import { providerFixtures } from '@/mocks/dto/providers';
import { OrgConnections as OrgConnectionsScreen, type OrgConnectionsProps } from './OrgConnections';
import { harborOrg } from './orgShellFrame';
import { ShellFrame } from './shellFrame';
import { viewport } from './viewports';

const noop = () => undefined;
const REQUEST_ID = 'req_01JD7Q3M8V2K';

const meta = {
  title: 'Screens/Connections',
  parameters: { layout: 'fullscreen' },
  globals: viewport(1440, 900),
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const { githubWorking, jiraWorking, jiraNeedsReconnect, trelloUnavailable } = connectionShowcase;
const pick = (id: string): ProviderDto => {
  const found = providerFixtures.find((p) => p.id === id);
  if (!found) throw new Error(`no provider fixture ${id}`);
  return found;
};
const github = pick('github');
const jira = pick('jira');
const tools = ['github', 'gitlab', 'jira', 'trello'].map(pick);
const toolsWithoutTrello = tools.filter((p) => p.id !== 'trello');

/**
 * The org menu with the Connections item after Invitations, as the page's route draws it. The shared org menu fixture
 * has no such item yet, so the stories add it here; a member has Projects only.
 */
function menuOf(viewer: 'owner' | 'member'): SubNavProps {
  const base = orgMenuFixtures[viewer];
  if (viewer === 'member') return base;
  const connections = {
    label: 'Connections',
    href: '/o/harbor-labs/settings/connections',
    icon: 'key' as const,
    active: true,
  };
  return {
    ...base,
    groups: base.groups.map((g) => {
      if (g.heading !== 'Settings' || !g.items) return g;
      const at = g.items.findIndex((it) => it.href.endsWith('/invitations')) + 1;
      return { ...g, items: [...g.items.slice(0, at), connections, ...g.items.slice(at)] };
    }),
  };
}

function Frame({
  viewer = 'owner',
  height = 900,
  children,
}: {
  viewer?: 'owner' | 'member';
  height?: number;
  children: ReactNode;
}) {
  return (
    <ShellFrame
      height={height}
      menuModel={menuOf(viewer)}
      topBar={{ user, crumbs: [{ label: 'Connections' }], org: harborOrg }}
    >
      {children}
    </ShellFrame>
  );
}

const page = (over: Partial<OrgConnectionsProps> = {}, layer?: ReactNode, viewer: 'owner' | 'member' = 'owner') => (
  <Frame viewer={viewer}>
    <OrgConnectionsScreen
      state="ready"
      providers={tools}
      connections={[githubWorking, jiraWorking]}
      canConnect
      onRetry={noop}
      onConnect={noop}
      onReconnect={noop}
      {...over}
    >
      {layer}
    </OrgConnectionsScreen>
  </Frame>
);

const dialog = (over: Partial<ConnectDialogProps> = {}) => (
  <ConnectDialog
    provider={jira}
    open
    saving={false}
    fieldErrors={{}}
    formError={null}
    onSubmit={noop}
    onRedirect={noop}
    onClose={noop}
    {...over}
  />
);
const jiraTyped = { siteUrl: 'https://harbor-labs.atlassian.net', email: 'kim.hale@harborlabs.dev' };

export const OrgConnections: Story = {
  name: 'Connections, owner or admin: connected tools and available tools',
  render: () => page(),
};

export const OrgConnectionsLoading: Story = {
  name: 'Connections, loading',
  render: () => page({ state: 'loading' }),
};
export const OrgConnectionsEmpty: Story = {
  name: 'Connections, none yet',
  render: () => page({ connections: [] }),
};
export const OrgConnectionsError: Story = {
  name: 'Connections, failed to load',
  render: () => page({ state: 'error', requestId: REQUEST_ID }),
};
export const OrgConnectionsForbidden: Story = {
  name: 'Connections, no access',
  render: () => page({ state: 'forbidden', projectsHref: '/o/harbor-labs/projects' }, undefined, 'member'),
};
export const OrgConnectionsReadOnly: Story = {
  name: 'Connections, read only: no Connect, no Reconnect',
  render: () => page({ canConnect: false, connections: [githubWorking, jiraNeedsReconnect] }),
};
export const OrgConnectionsNeedsReconnect: Story = {
  name: 'Connections, one needs reconnect',
  render: () => page({ connections: [githubWorking, jiraNeedsReconnect] }),
};
export const OrgConnectionsUnavailable: Story = {
  name: 'Connections, provider removed: Unavailable, not under Available tools',
  render: () => page({ connections: [githubWorking, trelloUnavailable], providers: toolsWithoutTrello }),
};
export const OrgConnectionsRowMenu: Story = {
  name: 'Connections, row menu open',
  render: () => page({ connections: [githubWorking, jiraNeedsReconnect], openMenuConnectionId: jiraNeedsReconnect.id }),
};
export const OrgConnectionsRowMenuProviderUsers: Story = {
  name: 'Connections, row menu with Provider users',
  render: () =>
    page({ connections: [githubWorking, jiraWorking], openMenuConnectionId: githubWorking.id, onProviderUsers: noop }),
};
export const OrgConnectionsConnecting: Story = {
  name: 'Connections, connecting: the button is busy',
  render: () => page({ connectingProviderId: 'gitlab' }),
};
export const OrgConnectionsConnectMethod: Story = {
  name: 'Connect GitHub, choose how',
  render: () => page({}, dialog({ provider: github })),
};
export const OrgConnectionsConnectFields: Story = {
  name: 'Connect Jira, the fields the provider declares',
  render: () => page({}, dialog()),
};
export const OrgConnectionsConnectFieldErrors: Story = {
  name: 'Connect Jira, field errors',
  render: () =>
    page(
      {},
      dialog({
        initialFields: { siteUrl: 'your-team' },
        fieldErrors: {
          siteUrl: 'Enter a full URL, like https://your-team.atlassian.net.',
          email: 'Enter an email address.',
          token: 'Enter the API token.',
        },
      }),
    ),
};
export const OrgConnectionsConnectSaving: Story = {
  name: 'Connect Jira, saving',
  render: () => page({}, dialog({ saving: true, initialFields: jiraTyped })),
};
export const OrgConnectionsConnectFormError: Story = {
  name: 'Connect Jira, failed: the text stays, the secret is cleared',
  render: () => page({}, dialog({ formError: { requestId: REQUEST_ID }, initialFields: jiraTyped })),
};
export const OrgConnectionsPhone: Story = {
  name: 'Phone: connections as cards',
  globals: viewport(390, 844),
  render: () => (
    <div style={{ width: 390, height: 844 }}>
      <Frame height={844}>
        <OrgConnectionsScreen
          state="ready"
          providers={tools}
          connections={[githubWorking, jiraNeedsReconnect]}
          canConnect
          onRetry={noop}
          onConnect={noop}
          onReconnect={noop}
        />
      </Frame>
    </div>
  ),
};
