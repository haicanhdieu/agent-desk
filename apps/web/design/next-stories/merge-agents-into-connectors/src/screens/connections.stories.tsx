import { isValidElement, type ReactElement, type ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import type { ProjectConnectionItemDto, ProviderDto } from '@agentdesk/contracts';
import { AppShell } from '@/components';
import type { ConnectPaneProps } from '../components/ConnectPane';
import { DisconnectDialog, type DisconnectDialogProps } from '@/components/DisconnectDialog';
import { WebhookConfigDialog, type WebhookConfigDialogProps } from '@/components/WebhookConfigDialog';
import { connectionShowcase, projectConnectionItems } from '@/mocks/dto/connections';
import { gitlabIssuedSecret, providerFixtures, trelloManaged } from '@/mocks/dto/providers';
import { ProjectConnections, type ProjectConnectionsProps } from './ProjectConnections';
import { ProviderReturn } from '@/screens/ProviderReturn';
import { ProjectShellFrame } from '@/screens/projectShellFrame';
import { viewport } from '@/screens/viewports';

const noop = () => undefined;
const REQUEST_ID = 'req_01JD7Q3M8V2K';
const RUNS_HREF = '/o/harbor-labs/p/invoicer-api/runs';

const meta = {
  title: 'Next/merge-agents-into-connectors/Screens/Connections',
  parameters: { layout: 'fullscreen' },
  globals: viewport(1440, 900),
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const { githubBoth, githubRepositoryOnly, githubNotUsed, jiraBoardOnly, trelloUnavailable } = projectConnectionItems;
const jiraNeedsReconnect: ProjectConnectionItemDto = {
  ...connectionShowcase.jiraNeedsReconnect,
  usedBy: { code: false, board: true },
};
const pick = (id: string): ProviderDto => {
  const found = providerFixtures.find((p) => p.id === id);
  if (!found) throw new Error(`no provider fixture ${id}`);
  return found;
};
const github = pick('github');
const jira = pick('jira');
const plugins = ['github', 'gitlab', 'jira', 'trello'].map(pick);
const pluginsWithoutTrello = plugins.filter((p) => p.id !== 'trello');

/** The project's shell, as the Connections route draws it. */
function Frame({ height = 900, children }: { height?: number; children: ReactNode }) {
  return (
    <ProjectShellFrame page={null} height={height} crumbs={[{ label: 'Connections' }]}>
      {children}
    </ProjectShellFrame>
  );
}

/** The layer over the page is a dialog (an element) or the pane beside the list (its props). */
const page = (over: Partial<ProjectConnectionsProps> = {}, layer?: ReactElement | ConnectPaneProps) => (
  <Frame>
    <ProjectConnections
      state="ready"
      providers={plugins}
      connections={[githubRepositoryOnly, jiraBoardOnly]}
      canManage
      canMapUsers
      onAdd={noop}
      onReconnect={noop}
      onDisconnect={noop}
      providerUsersHref={(id) => `/o/harbor-labs/p/invoicer-api/desk/connections/${id}/people`}
      onRetry={noop}
      {...(layer !== undefined && !isValidElement(layer) && { pane: layer })}
      {...over}
    >
      {isValidElement(layer) ? layer : undefined}
    </ProjectConnections>
  </Frame>
);

/** The pane's props: Add on the chosen plugin by default; `provider: null` is the plugin choices. */
const connectDialog = (over: Partial<ConnectPaneProps> = {}): ConnectPaneProps => ({
  mode: 'add',
  providers: plugins,
  provider: jira,
  onPick: noop,
  onBack: noop,
  saving: false,
  fieldErrors: {},
  formError: null,
  onSubmit: noop,
  onStart: noop,
  onClose: noop,
  ...over,
});
const appDialog = (over: Partial<ConnectPaneProps> = {}) =>
  connectDialog({ provider: github, initialMethod: 'app', ...over });
/** Reconnect: the pane opens on the saved method's fields, with no Back. */
const reconnectPane = (over: Partial<ConnectPaneProps> = {}) =>
  connectDialog({ mode: 'reconnect', onBack: undefined, ...over });
const appTyped = { appId: '1234567', slug: 'harbor-labs-desk' };
const jiraTyped = { site: 'https://harbor-labs.atlassian.net', email: 'kim.hale@harborlabs.dev' };
const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----\n';

const disconnect = (over: Partial<DisconnectDialogProps> = {}) => (
  <DisconnectDialog
    open
    mode="disconnect"
    provider="GitHub"
    serves={{ code: true, board: true }}
    webhookNote={false}
    busy={false}
    onConfirm={noop}
    onCancel={noop}
    {...over}
  />
);

export const ProjectConnectionsPage: Story = {
  name: 'Connections: list with Add connection',
  render: () => page(),
};
export const ProjectConnectionsLoading: Story = {
  name: 'Connections, loading',
  render: () => page({ state: 'loading' }),
};
export const ProjectConnectionsEmpty: Story = {
  name: 'Connections, none yet',
  render: () => page({ connections: [] }),
};
export const ProjectConnectionsError: Story = {
  name: 'Connections, failed to load',
  render: () => page({ state: 'error', requestId: REQUEST_ID }),
};
export const ProjectConnectionsNeedsReconnect: Story = {
  name: 'Connections, one needs reconnect',
  render: () => page({ connections: [githubRepositoryOnly, jiraNeedsReconnect] }),
};

const trelloManagedNeedsReconnect: ProjectConnectionItemDto = {
  ...connectionShowcase.trelloUnavailable,
  provider: trelloManaged.id,
  health: 'needs_reconnect',
  usedBy: { code: false, board: true },
};

export const ProjectConnectionsManagedNeedsReconnect: Story = {
  name: 'Connections, a managed provider needs reconnect',
  render: () =>
    page({ providers: [...plugins, trelloManaged], connections: [githubRepositoryOnly, trelloManagedNeedsReconnect] }),
};

export const ProjectConnectionsManagedProvider: Story = {
  name: 'Connections, a managed provider connected',
  render: () =>
    page({
      providers: [...plugins, trelloManaged],
      connections: [
        githubRepositoryOnly,
        {
          ...trelloManagedNeedsReconnect,
          health: 'working',
          webhook: { available: true, configured: false, configuredAt: null },
        },
      ],
    }),
};
export const ProjectConnectionsUnavailable: Story = {
  name: 'Connections, plugin removed: Unavailable, initials in the tile',
  render: () => page({ connections: [githubRepositoryOnly, trelloUnavailable], providers: pluginsWithoutTrello }),
};
export const ProjectConnectionsNotUsed: Story = {
  name: 'Connections, a plugin the project does not use yet',
  render: () => page({ connections: [githubNotUsed, jiraBoardOnly] }),
};
export const ProjectConnectionsRowMenu: Story = {
  name: 'Connections, row menu: Reconnect, Provider users, Disconnect',
  render: () => page({ connections: [githubBoth, jiraBoardOnly], openMenuConnectionId: githubBoth.id }),
};
export const ProjectConnectionsConnectMethod: Story = {
  name: 'Add connection, GitHub: choose how',
  render: () => page({}, connectDialog({ provider: github })),
};
export const ProjectConnectionsConnectFields: Story = {
  name: 'Connect GitHub, the App fields the plugin declares',
  render: () => page({}, appDialog()),
};
export const ProjectConnectionsConnectFilePicked: Story = {
  name: 'Connect GitHub, private key picked: only the file name shows',
  render: () => page({}, appDialog({ initialFields: appTyped })),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.upload(
      canvas.getByLabelText('Private key'),
      new File([pem], 'harbor-labs-desk.private-key.pem', { type: 'text/plain' }),
    );
    await expect(await canvas.findByText('harbor-labs-desk.private-key.pem')).toBeInTheDocument();
  },
};
export const ProjectConnectionsConnectFieldErrors: Story = {
  name: 'Connect GitHub, field errors in the plugin words',
  render: () =>
    page(
      {},
      appDialog({
        fieldErrors: {
          appId: 'Enter the numeric App ID.',
          slug: 'Enter the App slug.',
          privateKey: 'Choose the private key file (.pem) for this App.',
        },
      }),
    ),
};
export const ProjectConnectionsConnectKeyMismatch: Story = {
  name: 'Connect GitHub, the key does not match: the file is cleared, App ID and slug stay',
  render: () =>
    page({}, appDialog({ initialFields: appTyped, fieldErrors: { slug: 'This slug does not match the App ID.' } })),
};
export const ProjectConnectionsConnectRedirecting: Story = {
  name: 'Connect GitHub, on the way to GitHub',
  render: () => page({}, appDialog({ initialFields: appTyped, saving: true })),
};
export const ProjectConnectionsConnectFormError: Story = {
  name: 'Connect Jira, failed: the text stays, the secret is cleared',
  render: () => page({}, connectDialog({ formError: { requestId: REQUEST_ID }, initialFields: jiraTyped })),
};
export const ProjectConnectionsReconnectFields: Story = {
  name: 'Reconnect GitHub, the same fields, non-secret fields empty',
  render: () => page({}, reconnectPane({ provider: github, initialMethod: 'app' })),
};
export const ProjectConnectionsReturnError: Story = {
  name: 'Back from the provider, not finished: Back to Connections',
  decorators: [
    (S) => (
      <AppShell height={900} topBar={null}>
        <S />
      </AppShell>
    ),
  ],
  render: () => (
    <ProviderReturn
      state={{ kind: 'failed', requestId: REQUEST_ID }}
      what="connection"
      restartHref="/o/harbor-labs/p/invoicer-api/desk/connections"
      restartLabel="Back to Connections"
    />
  ),
};
export const ProjectConnectionsDisconnect: Story = {
  name: 'Disconnect, the plugin serves the repository and the board',
  render: () => page({ connections: [githubBoth, jiraBoardOnly] }, disconnect()),
};
export const ProjectConnectionsDisconnectRepository: Story = {
  name: 'Disconnect, the plugin serves the repository',
  render: () => page({}, disconnect({ serves: { code: true, board: false } })),
};
export const ProjectConnectionsDisconnectBoard: Story = {
  name: 'Disconnect, the plugin serves the board',
  render: () => page({}, disconnect({ provider: 'Jira', serves: { code: false, board: true } })),
};
export const ProjectConnectionsDisconnectNotUsed: Story = {
  name: 'Disconnect, the plugin is not used',
  render: () =>
    page({ connections: [githubNotUsed, jiraBoardOnly] }, disconnect({ serves: { code: false, board: false } })),
};
export const ProjectConnectionsDisconnecting: Story = {
  name: 'Disconnecting: the dialog is busy',
  render: () => page({}, disconnect({ busy: true })),
};
export const ProjectConnectionsDisconnectRefused: Story = {
  name: 'Disconnect refused: runs are in progress',
  render: () => page({}, disconnect({ refusal: { runsInProgress: 3, runsHref: RUNS_HREF } })),
};
const phonePage = (pane?: ConnectPaneProps) => (
  <div style={{ width: 390, height: 844 }}>
    <ProjectShellFrame page={null} height={844} crumbs={[{ label: 'Connections' }]}>
      <ProjectConnections
        state="ready"
        providers={plugins}
        connections={[githubRepositoryOnly, jiraNeedsReconnect]}
        canManage
        canMapUsers
        onAdd={noop}
        onReconnect={noop}
        onDisconnect={noop}
        providerUsersHref={(id) => `/o/harbor-labs/p/invoicer-api/desk/connections/${id}/people`}
        onRetry={noop}
        pane={pane}
      />
    </ProjectShellFrame>
  </div>
);
export const ProjectConnectionsPhone: Story = {
  name: 'Phone: connections as cards, Add connection above the rows',
  globals: viewport(390, 844),
  render: () => phonePage(),
};
export const ProjectConnectionsPhonePane: Story = {
  name: 'Phone: the Add connection pane replaces the list',
  globals: viewport(390, 844),
  render: () => phonePage(connectDialog({ provider: null })),
};
export const ProjectConnectionsAddPicker: Story = {
  name: 'Add connection, the plugin choices with logos beside the list',
  render: () => page({}, connectDialog({ provider: null })),
};
export const ProjectConnectionsAddPickerNone: Story = {
  name: 'Add connection, no plugin installed',
  render: () => page({ providers: [] }, connectDialog({ provider: null, providers: [] })),
};
export const ProjectConnectionsLogos: Story = {
  name: 'Connections, plugins with their real logos',
  render: () =>
    page({
      providers: plugins,
      connections: [githubRepositoryOnly, jiraBoardOnly, projectConnectionItems.gitlabBotWorking],
    }),
};
export const ProjectConnectionsReadOnly: Story = {
  name: 'Connections, a member: no Add connection, no row actions',
  render: () => page({ canManage: false, canMapUsers: false }),
};
export const ProjectConnectionsEmptyReadOnly: Story = {
  name: 'Connections, none yet, a member: no Add connection',
  render: () => page({ connections: [], canManage: false }),
};

const gitlab = pick('gitlab');
const { gitlabBotWorking, gitlabPersonalWorking, gitlabNeedsReconnect } = projectConnectionItems;
const gitlabDialog = (over: Partial<ConnectPaneProps> = {}) => connectDialog({ provider: gitlab, ...over });
/** The one message a method shows under its token field, as the plugin declares it. */
const tokenMessage = (methodId: 'bot' | 'pat'): string => {
  const method = gitlab.connect.find((m) => m.id === methodId);
  const message = method?.kind === 'form' ? method.fields[0]?.messages?.invalid : undefined;
  if (message === undefined) throw new Error(`no token message for ${methodId}`);
  return message;
};

export const ProjectConnectionsGitLabMethod: Story = {
  name: 'Connect GitLab, choose how',
  render: () => page({}, gitlabDialog()),
};
export const ProjectConnectionsGitLabBotFields: Story = {
  name: 'Connect GitLab, bot account fields',
  render: () => page({}, gitlabDialog({ initialMethod: 'bot' })),
};
export const ProjectConnectionsGitLabPersonalFields: Story = {
  name: 'Connect GitLab, personal access token fields',
  render: () => page({}, gitlabDialog({ initialMethod: 'pat' })),
};
export const ProjectConnectionsGitLabBotError: Story = {
  name: 'Connect GitLab, bot token refused',
  render: () => page({}, gitlabDialog({ initialMethod: 'bot', fieldErrors: { token: tokenMessage('bot') } })),
};
export const ProjectConnectionsGitLabPersonalError: Story = {
  name: 'Connect GitLab, personal access token refused',
  render: () => page({}, gitlabDialog({ initialMethod: 'pat', fieldErrors: { token: tokenMessage('pat') } })),
};
export const ProjectConnectionsGitLabSaving: Story = {
  name: 'Connect GitLab, connecting',
  render: () => page({}, gitlabDialog({ initialMethod: 'bot', saving: true })),
};
export const ProjectConnectionsGitLabUnavailable: Story = {
  name: 'Connect GitLab, GitLab did not answer',
  render: () => page({}, gitlabDialog({ initialMethod: 'bot', error: 'unavailable' })),
};
export const ProjectConnectionsGitLabOtherAccount: Story = {
  name: 'Reconnect GitLab, the token is of another account',
  render: () =>
    page(
      { connections: [gitlabNeedsReconnect] },
      gitlabDialog({
        mode: 'reconnect',
        onBack: undefined,
        initialMethod: 'bot',
        formError: { requestId: REQUEST_ID },
      }),
    ),
};
export const ProjectConnectionsGitLabConnected: Story = {
  name: 'Connections, GitLab bot and personal connected',
  render: () => page({ connections: [gitlabBotWorking, gitlabPersonalWorking], onConfigureWebhook: noop }),
};
export const ProjectConnectionsGitLabNeedsReconnect: Story = {
  name: 'Connections, GitLab needs reconnect',
  render: () => page({ connections: [gitlabNeedsReconnect], onConfigureWebhook: noop }),
};

const gitlabWebhookUrl = `https://agentdesk.example.test/webhooks/gitlab/harbor-labs/${gitlabBotWorking.id}`;
const gitlabWebhook = (over: Partial<WebhookConfigDialogProps> = {}) => {
  const setup = gitlab.webhookSetup;
  if (!setup) throw new Error('the GitLab fixture declares no webhook setup');
  return (
    <WebhookConfigDialog
      open
      provider={gitlab.displayName}
      config={{
        url: gitlabWebhookUrl,
        values: [{ label: 'Webhook URL', value: gitlabWebhookUrl }, ...setup.values],
        steps: setup.steps,
        usesSecret: setup.usesSecret,
        issuedSecret: gitlabIssuedSecret,
        configured: false,
        configuredAt: null,
        lastEventAt: null,
      }}
      loading={false}
      loadError={false}
      saving={false}
      saveError={false}
      onSave={noop}
      onClose={noop}
      onRetry={noop}
      {...over}
    />
  );
};
const webhookPage = (over: Partial<WebhookConfigDialogProps> = {}) =>
  page({ connections: [gitlabBotWorking], onConfigureWebhook: noop }, gitlabWebhook(over));

export const ProjectConnectionsGitLabWebhook: Story = {
  name: 'Configure webhook, GitLab signing token and steps',
  render: () => webhookPage(),
};
export const ProjectConnectionsGitLabWebhookLoading: Story = {
  name: 'Configure webhook, GitLab, loading',
  render: () => webhookPage({ config: undefined, loading: true }),
};
export const ProjectConnectionsGitLabWebhookError: Story = {
  name: 'Configure webhook, GitLab, failed to load',
  render: () => webhookPage({ config: undefined, loadError: true }),
};

const jiraUnavailable: ProjectConnectionItemDto = { ...jiraBoardOnly, health: 'unavailable' };
const jiraWebhookUrl = `https://agentdesk.example.test/webhooks/jira/harbor-labs/${jiraBoardOnly.id}`;
const jiraWebhook = (over: Partial<WebhookConfigDialogProps> = {}) => {
  const setup = jira.webhookSetup;
  if (!setup) throw new Error('the Jira fixture declares no webhook setup');
  return (
    <WebhookConfigDialog
      open
      provider={jira.displayName}
      config={{
        url: jiraWebhookUrl,
        values: [{ label: 'Webhook URL', value: jiraWebhookUrl }, ...setup.values],
        steps: setup.steps,
        usesSecret: setup.usesSecret,
        configured: false,
        configuredAt: null,
        lastEventAt: null,
      }}
      loading={false}
      loadError={false}
      saving={false}
      saveError={false}
      onSave={noop}
      onClose={noop}
      onRetry={noop}
      {...over}
    />
  );
};

export const ProjectConnectionsJiraWorking: Story = {
  name: 'Connections, Jira working, Configure webhook in the row menu',
  render: () =>
    page({ connections: [jiraBoardOnly], onConfigureWebhook: noop, openMenuConnectionId: jiraBoardOnly.id }),
};
export const ProjectConnectionsJiraUnavailable: Story = {
  name: 'Connections, Jira unavailable: did not answer, will check again',
  render: () => page({ connections: [jiraUnavailable], onConfigureWebhook: noop }),
};
export const ProjectConnectionsJiraNeedsReconnect: Story = {
  name: 'Connections, Jira needs reconnect',
  render: () => page({ connections: [jiraNeedsReconnect], onConfigureWebhook: noop }),
};
export const ProjectConnectionsJiraConnectHelp: Story = {
  name: 'Connect Jira, help on each field and the API token link',
  render: () => page({}, connectDialog()),
};
export const ProjectConnectionsJiraConnectRefusedField: Story = {
  name: 'Connect Jira, refused: message on the API token field',
  render: () =>
    page(
      {},
      connectDialog({
        initialFields: jiraTyped,
        refusedField: 'apiToken',
        fieldErrors: { apiToken: 'Jira refused the email or token. Check both; Jira does not say which one is wrong.' },
      }),
    ),
};
export const ProjectConnectionsJiraConnectRefusedBanner: Story = {
  name: 'Connect Jira, 403 or lockout: banner for the whole form',
  render: () => page({}, connectDialog({ initialFields: jiraTyped, error: 'refused', formError: { requestId: null } })),
};
export const ProjectConnectionsJiraConnectUnreachable: Story = {
  name: 'Connect Jira, did not answer',
  render: () =>
    page({}, connectDialog({ initialFields: jiraTyped, error: 'unavailable', formError: { requestId: REQUEST_ID } })),
};
export const ProjectConnectionsJiraWebhook: Story = {
  name: 'Configure webhook, Jira: URL, event, JQL hint, secret',
  render: () => page({ connections: [jiraBoardOnly], onConfigureWebhook: noop }, jiraWebhook()),
};
export const ProjectConnectionsJiraWebhookLoading: Story = {
  name: 'Configure webhook, Jira, loading',
  render: () =>
    page({ connections: [jiraBoardOnly], onConfigureWebhook: noop }, jiraWebhook({ config: undefined, loading: true })),
};
export const ProjectConnectionsJiraWebhookError: Story = {
  name: 'Configure webhook, Jira, failed to load',
  render: () =>
    page(
      { connections: [jiraBoardOnly], onConfigureWebhook: noop },
      jiraWebhook({ config: undefined, loadError: true }),
    ),
};
