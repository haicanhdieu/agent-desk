import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import type { BoardDto, ProviderDto, RepoDto } from '@agentdesk/contracts';
import { DEFAULT_POLL_INTERVAL, triggerSideCopy, webhookReasonCopy } from '@/mocks/connection';
import { ShellFrame } from './shellFrame';
import { CommandChip } from '@/ds';
import {
  agentKindViews,
  agentSettings,
  connectionCopy,
  providerPickerChoices,
  promptSystemLines,
  rules,
  setupPlugins,
  setupScript,
  skillTemplates,
  TRIAGE_PROMPT,
  user,
} from '@/mocks';
import type { TriggerMode } from '@/mocks/types';
import { setupBoards, setupConnections, setupRepos } from '@/mocks/dto/boards';
import { providerFixtures } from '@/mocks/dto/providers';
import { Setup1 as Setup1Screen, type ListState, type SetupModeGroup } from './Setup1';
import { Setup2 as Setup2Screen, type Setup2Props } from './Setup2';
import { Setup3 as Setup3Screen } from './Setup3';
import { toModelList } from '@/components';
import { agentModelsFixtures } from '@/mocks/dto/agentModels';
import { Setup4 as Setup4Screen } from './Setup4';
import { SetupReady as SetupReadyScreen } from './SetupReady';
import { SetupWorkspace as SetupWorkspaceScreen } from './SetupWorkspace';
import { viewport } from './viewports';

// Artboards come from canvas.json: Setup1, Setup1Polling, Setup1PollingOk, SetupWorkspace 1440x1000; the rest 1440x900.
// The shell draws the bar; SetupLayout puts the stepper in the shell's menu slot and draws the single <main>.
const meta = {
  title: 'Screens/Setup',
  globals: viewport(1440, 900),
  parameters: { layout: 'fullscreen', artboardHeight: 900 },
  decorators: [
    (S, ctx) => {
      const h = ctx.parameters.artboardHeight as number;
      // A story with `parameters.shell` brings its own ShellFrame; the others sit in the wizard shell.
      if (ctx.parameters.shell) return <S />;
      return (
        <div style={{ width: 1440, height: h }}>
          <WizardFrame height={h}>
            <S />
          </WizardFrame>
        </div>
      );
    },
  ],
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const harbor = { id: 'org-harbor', slug: 'harbor-labs', name: 'Harbor Labs' };
/** The scope crumb of the wizard's bar: an owner of one org. */
const org = {
  current: harbor,
  orgs: [harbor],
  platformAdmin: false,
  orgHref: (o: { slug: string }) => `/o/${o.slug}/projects`,
  createHref: '/platform/orgs/new',
};

const tall = { parameters: { artboardHeight: 1000 }, globals: viewport(1440, 1000) };

const repo = 'harbor-labs/invoicer-api';
const projectName = 'invoicer-api';
const rule = rules[0];

const manageUrl = 'https://github.com/organizations/harbor-labs/settings/installations/1001';

const setup1 = {
  projectName,
  repos: [
    { name: repo, meta: 'Private, updated 2 hours ago', manageUrl },
    { name: 'harbor-labs/invoicer-web', meta: 'Private, updated yesterday', manageUrl },
    { name: 'harbor-labs/infra-k8s', meta: 'Private, updated 5 days ago', manageUrl },
  ],
  selected: repo,
  installedOn: 'harbor-labs',
  nextHref: '#',
};

export const Setup1: Story = {
  name: 'Setup 1, connect repository, webhook',
  ...tall,
  render: () => <Setup1Screen {...setup1} pingAt="14:01:37" />,
};
export const Setup1NameOnly: Story = {
  name: 'Setup 1, name only: the repository and board come after',
  ...tall,
  render: () => <Setup1Screen nameOnly projectName={projectName} nextHref="#" />,
};

export const Setup1Polling: Story = {
  name: 'Setup 1, polling, first check',
  ...tall,
  render: () => <Setup1Screen {...setup1} mode="polling" polling={{ state: 'checking' }} />,
};

export const Setup1PollingOk: Story = {
  name: 'Setup 1, polling connected',
  ...tall,
  render: () => <Setup1Screen {...setup1} mode="polling" polling={{ state: 'ok', lastChecked: '20s ago' }} />,
};

export const Setup1RefreshRepos: Story = {
  name: 'Setup 1, refresh repositories',
  ...tall,
  render: () => <Setup1Screen {...setup1} pingAt="14:01:37" onRefresh={() => undefined} />,
};

export const Setup1ReconnectGithub: Story = {
  name: 'Setup 1, reconnect GitHub',
  ...tall,
  render: () => (
    <Setup1Screen {...setup1} onRefresh={() => undefined} reconnectRequired onReconnect={() => undefined} />
  ),
};

export const Setup1Refreshing: Story = {
  name: 'Setup 1, refreshing repositories',
  ...tall,
  render: () => <Setup1Screen {...setup1} pingAt="14:01:37" onRefresh={() => undefined} refreshing />,
};

export const Setup1NoRepositories: Story = {
  name: 'Setup 1, no repositories, app not installed',
  ...tall,
  render: () => (
    <Setup1Screen
      {...setup1}
      repos={[]}
      selected=""
      installedOn=""
      onConnect={() => undefined}
      onRefresh={() => undefined}
    />
  ),
};

export const Setup1NoRepositoriesAccess: Story = {
  name: 'Setup 1, no repositories, app installed without access',
  ...tall,
  render: () => (
    <Setup1Screen
      {...setup1}
      repos={[]}
      selected=""
      accessHref={manageUrl}
      onConnect={() => undefined}
      onRefresh={() => undefined}
    />
  ),
};

export const Setup1PollingFailed: Story = {
  name: 'Setup 1, polling failed',
  ...tall,
  render: () => (
    <Setup1Screen
      {...setup1}
      mode="polling"
      polling={{ state: 'failed', reason: connectionCopy.reasons.tokenRevoked }}
    />
  ),
};

// Step 1 with a repository and a board picked from connections. A story passes `onContinue` so Continue is the button
// the route draws; its play function says whether Continue may be pressed.
const REQUEST_ID = 'req_01JD7Q3M8V2K';
const noop = () => undefined;
const { githubWorking, gitlabWorking, jiraWorking, trelloWorking, githubNeedsReconnect } = setupConnections;
const connectionsHref = '/o/harbor-labs/p/invoicer-api/desk/connections';
const bothModes: TriggerMode[] = ['webhook', 'polling'];

const split = {
  projectName,
  orgName: harbor.name,
  providers: providerFixtures,
  codeConnections: [githubWorking, gitlabWorking],
  boardConnections: [jiraWorking, githubWorking, gitlabWorking, trelloWorking],
  codeConnectionId: githubWorking.id,
  boardConnectionId: jiraWorking.id,
  repos: { state: 'ready', items: setupRepos.harbor } satisfies ListState<RepoDto>,
  boards: { state: 'ready', items: setupBoards.jira } satisfies ListState<BoardDto>,
  selectedRepo: repo,
  selectedBoard: 'ACME',
  triggerModes: bothModes,
  canConnect: true,
  connectionsHref,
  onContinue: noop,
  nextHref: '#',
};
/** The sides that have not loaded or have nothing to pick leave the trigger choice out, as the boards do. */
const noTrigger = { triggerModes: [] as TriggerMode[], selectedRepo: '', selectedBoard: '' };

const continueIs =
  (enabled: boolean): Story['play'] =>
  async ({ canvasElement }) => {
    const button = within(canvasElement).getByRole('button', { name: 'Continue' });
    if (enabled) await expect(button).toBeEnabled();
    else await expect(button).toBeDisabled();
  };

export const Setup1Mixed: Story = {
  name: 'Setup 1, repository on GitHub, board on Jira',
  ...tall,
  render: () => <Setup1Screen {...split} />,
  play: continueIs(true),
};

export const Setup1SameConnection: Story = {
  name: 'Setup 1, repository and board on the same connection',
  ...tall,
  render: () => (
    <Setup1Screen
      {...split}
      boardConnectionId={githubWorking.id}
      boards={{ state: 'ready', items: setupBoards.github }}
      selectedBoard="harbor-labs/invoicer-api"
    />
  ),
  play: continueIs(true),
};

// Trigger mode per side (#434): a mode group per side, Polling preselected, and the after-create webhook display.
const tallModes = { parameters: { artboardHeight: 1240 }, globals: viewport(1440, 1240) };
const webhookGuide = 'https://docs.example.com/webhooks';
const jiraTip = 'Webhooks need a Jira account that is allowed to create webhooks (Jira admin).';
const githubTip =
  'Webhooks need admin rights on the repository. With the GitHub App, the deployment’s GITHUB_WEBHOOK_SECRET must be set.';
// Jira offers Webhook here, with the tips the providers carry.
const webhookProviders: ProviderDto[] = providerFixtures.map((p) => {
  if (p.id === 'jira') return { ...p, intake: ['webhook', 'polling'], webhookTip: jiraTip, docsUrl: webhookGuide };
  if (p.id === 'github') return { ...p, webhookTip: githubTip, docsUrl: webhookGuide };
  return p;
});
const polling10 = { mode: 'polling', interval: DEFAULT_POLL_INTERVAL } as const;
const webhookOn = { mode: 'webhook', interval: DEFAULT_POLL_INTERVAL } as const;
const modeGroup = (side: 'both' | 'code' | 'board', over: Partial<SetupModeGroup> = {}): SetupModeGroup => ({
  side,
  label: triggerSideCopy.setupModeLabel[side],
  modes: bothModes,
  value: polling10,
  ...over,
});
const boardProblem = (provider: string, tip: string) => ({
  ...webhookReasonCopy('no_permission', 'board', provider),
  tip,
  href: webhookGuide,
});
const mixedModes = {
  ...split,
  providers: webhookProviders,
  triggerModes: [],
  modeGroups: [modeGroup('code'), modeGroup('board')],
};
const createdWithWebhook = {
  ...mixedModes,
  modeGroups: [modeGroup('code'), modeGroup('board', { value: webhookOn })],
};

export const Setup1MixedModes: Story = {
  name: 'Setup 1, a mode group per side, Polling preselected',
  ...tallModes,
  render: () => <Setup1Screen {...mixedModes} />,
  play: async ({ canvasElement }) => {
    const view = within(canvasElement);
    await expect(view.getByRole('button', { name: 'Continue' })).toBeEnabled();
    await expect(view.getAllByText(triggerSideCopy.setupModeHelp)).toHaveLength(2);
    await expect(view.queryByText('Setting up webhooks on Jira')).toBeNull();
  },
};

export const Setup1SameConnectionModes: Story = {
  name: 'Setup 1, one mode group for the same connection, Polling preselected',
  ...tallModes,
  render: () => (
    <Setup1Screen
      {...mixedModes}
      boardConnectionId={githubWorking.id}
      boards={{ state: 'ready', items: setupBoards.github }}
      selectedBoard="harbor-labs/invoicer-api"
      modeGroups={[modeGroup('both')]}
    />
  ),
  play: async ({ canvasElement }) => {
    const view = within(canvasElement);
    await expect(view.getAllByText(triggerSideCopy.setupModeHelp)).toHaveLength(1);
    await expect(view.getByText(triggerSideCopy.setupModeLabel.both)).toBeInTheDocument();
  },
};

export const Setup1WebhookUnavailable: Story = {
  name: 'Setup 1, Webhook not offered on the board',
  ...tallModes,
  render: () => (
    <Setup1Screen
      {...mixedModes}
      modeGroups={[
        modeGroup('code'),
        modeGroup('board', {
          modes: ['polling'],
          unavailable: {
            ...webhookReasonCopy('deployment_not_ready', 'board', 'Jira'),
            tip: jiraTip,
            href: webhookGuide,
          },
        }),
      ]}
    />
  ),
  play: async ({ canvasElement }) => {
    const view = within(canvasElement);
    await expect(view.getByText(/Webhook is not available for this connection/)).toBeInTheDocument();
    await expect(view.getByRole('button', { name: 'Continue' })).toBeEnabled();
  },
};

export const Setup1WebhookLastFailure: Story = {
  name: 'Setup 1, last webhook setup failed, Webhook still offered',
  ...tallModes,
  render: () => (
    <Setup1Screen
      {...mixedModes}
      modeGroups={[
        modeGroup('code', {
          lastFailure: {
            ...webhookReasonCopy('no_permission', 'repository', 'GitHub'),
            tip: githubTip,
            href: webhookGuide,
          },
        }),
        modeGroup('board'),
      ]}
    />
  ),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText(/Last webhook setup failed/)).toBeInTheDocument();
  },
};

export const Setup1WebhookFailed: Story = {
  name: 'Setup 1, Continue with Webhook failed, picks kept',
  ...tallModes,
  render: () => (
    <Setup1Screen
      {...mixedModes}
      modeGroups={[modeGroup('code'), modeGroup('board', { value: webhookOn, error: boardProblem('Jira', jiraTip) })]}
    />
  ),
  play: async ({ canvasElement }) => {
    const view = within(canvasElement);
    await expect(view.getByRole('alert')).toHaveTextContent('Could not set up the webhook');
    await expect(view.getByRole('button', { name: 'Continue' })).toBeEnabled();
  },
};

export const Setup1WebhookWaiting: Story = {
  name: 'Setup 1, created, waiting for the first comment',
  ...tallModes,
  render: () => <Setup1Screen {...createdWithWebhook} webhookStatus={{ state: 'waiting' }} />,
  play: async ({ canvasElement }) => {
    const view = within(canvasElement);
    await expect(view.getByText(triggerSideCopy.webhookSetUp)).toBeInTheDocument();
    await expect(view.getByText('Setting up webhooks on Jira')).toBeInTheDocument();
  },
};

export const Setup1WebhookChecking: Story = {
  name: 'Setup 1, created, checking the webhook',
  ...tallModes,
  render: () => <Setup1Screen {...createdWithWebhook} webhookStatus={{ state: 'checking' }} />,
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText(triggerSideCopy.checking)).toBeInTheDocument();
  },
};

export const Setup1WebhookFailedAfterCreate: Story = {
  name: 'Setup 1, created, webhook failed, Webhook still offered',
  ...tallModes,
  render: () => (
    <Setup1Screen
      {...mixedModes}
      modeGroups={[modeGroup('code'), modeGroup('board', { value: webhookOn, error: boardProblem('Jira', jiraTip) })]}
      webhookStatus={{ state: 'failed' }}
    />
  ),
  play: async ({ canvasElement }) => {
    const view = within(canvasElement);
    await expect(view.getByRole('alert')).toHaveTextContent('Could not set up the webhook');
    await expect(view.getByText('Setting up webhooks on Jira')).toBeInTheDocument();
  },
};

export const Setup1WebhookReceived: Story = {
  name: 'Setup 1, created, first comment received',
  ...tallModes,
  render: () => <Setup1Screen {...createdWithWebhook} webhookStatus={{ state: 'received', at: '14:01:37' }} />,
  play: async ({ canvasElement }) => {
    const view = within(canvasElement);
    await expect(view.getByText('First comment received at 14:01:37')).toBeInTheDocument();
    await expect(view.queryByText('Setting up webhooks on Jira')).toBeNull();
  },
};

export const Setup1NoConnection: Story = {
  name: 'Setup 1, no tool connected, owner or admin',
  ...tall,
  render: () => (
    <Setup1Screen
      {...split}
      {...noTrigger}
      codeConnections={[]}
      boardConnections={[]}
      codeConnectionId=""
      boardConnectionId=""
      repos={{ state: 'ready', items: [] }}
      boards={{ state: 'ready', items: [] }}
    />
  ),
  play: continueIs(false),
};

export const Setup1NoConnectionMember: Story = {
  name: 'Setup 1, no tool connected, member: ask an admin',
  ...tall,
  render: () => (
    <Setup1Screen
      {...split}
      {...noTrigger}
      canConnect={false}
      codeConnections={[]}
      boardConnections={[]}
      codeConnectionId=""
      boardConnectionId=""
      repos={{ state: 'ready', items: [] }}
      boards={{ state: 'ready', items: [] }}
    />
  ),
  play: continueIs(false),
};

export const Setup1NoBoardConnection: Story = {
  name: 'Setup 1, no connected tool offers a board',
  ...tall,
  render: () => (
    <Setup1Screen
      {...split}
      triggerModes={[]}
      selectedBoard=""
      boardConnections={[]}
      boardConnectionId=""
      boards={{ state: 'ready', items: [] }}
    />
  ),
  play: continueIs(false),
};

export const Setup1NeedsReconnect: Story = {
  name: 'Setup 1, the repository connection needs reconnect',
  ...tall,
  render: () => (
    <Setup1Screen
      {...split}
      {...noTrigger}
      selectedBoard="ACME"
      codeConnections={[githubNeedsReconnect, gitlabWorking]}
      codeConnectionId={githubNeedsReconnect.id}
    />
  ),
  play: continueIs(false),
};

export const Setup1RepoLoading: Story = {
  name: 'Setup 1, repositories loading',
  ...tall,
  render: () => <Setup1Screen {...split} {...noTrigger} selectedBoard="ACME" repos={{ state: 'loading' }} />,
  play: continueIs(false),
};

export const Setup1RepoEmpty: Story = {
  name: 'Setup 1, no repositories on the connection',
  ...tall,
  render: () => (
    <Setup1Screen
      {...split}
      {...noTrigger}
      selectedBoard="ACME"
      codeConnections={[{ ...githubWorking, manageUrl }, gitlabWorking]}
      repos={{ state: 'ready', items: [] }}
    />
  ),
  play: continueIs(false),
};

export const Setup1RepoError: Story = {
  name: 'Setup 1, repositories failed to load',
  ...tall,
  render: () => (
    <Setup1Screen
      {...split}
      {...noTrigger}
      selectedBoard="ACME"
      repos={{ state: 'error', requestId: REQUEST_ID }}
      onRetryRepos={noop}
    />
  ),
  play: continueIs(false),
};

export const Setup1BoardLoading: Story = {
  name: 'Setup 1, boards loading',
  ...tall,
  render: () => <Setup1Screen {...split} {...noTrigger} selectedRepo={repo} boards={{ state: 'loading' }} />,
  play: continueIs(false),
};

export const Setup1BoardEmpty: Story = {
  name: 'Setup 1, no boards on the connection',
  ...tall,
  render: () => <Setup1Screen {...split} {...noTrigger} selectedRepo={repo} boards={{ state: 'ready', items: [] }} />,
  play: continueIs(false),
};

export const Setup1BoardError: Story = {
  name: 'Setup 1, boards failed to load',
  ...tall,
  render: () => (
    <Setup1Screen
      {...split}
      {...noTrigger}
      selectedRepo={repo}
      boards={{ state: 'error', requestId: REQUEST_ID }}
      onRetryBoards={noop}
    />
  ),
  play: continueIs(false),
};

export const Setup1FieldErrors: Story = {
  name: 'Setup 1, no repository or board picked',
  ...tall,
  render: () => (
    <Setup1Screen
      {...split}
      selectedRepo=""
      selectedBoard=""
      fieldErrors={{ repo: 'Pick a repository.', board: 'Pick a board.' }}
    />
  ),
};

/** Standard names while no credential exists, per provider (the Add agent pane's `no_credential` note). */
const builtinList = (ids: string[]) =>
  toModelList(
    {
      status: 'success',
      data: { source: 'builtin', reason: 'no_credential', models: ids.map((id) => ({ id, label: id })) },
    },
    null,
  );
const liveModels = toModelList({ status: 'success', data: agentModelsFixtures.live }, null);
const noCredentialModels = toModelList({ status: 'success', data: agentModelsFixtures.noCredential }, null);

const setup2Props = {
  projectName,
  repo,
  kinds: agentKindViews,
  providers: providerPickerChoices,
  secretState: 'entering' as const,
  modelList: liveModels,
  modelLists: {
    claude: noCredentialModels,
    codex: builtinList(['gpt-5-codex', 'gpt-5']),
    opencode: builtinList([]),
  },
  maxConcurrent: agentSettings.maxConcurrent,
  onContinue: () => undefined,
};
type Canvas = ReturnType<typeof within>;
const pickRadio = (c: Canvas, name: string) => userEvent.click(c.getByRole('radio', { name }));

/** The board: nothing picked, the three agents and the ten Coming soon chips; no field shows yet. */
export const Setup2DefaultAgent: Story = {
  name: 'Setup 2, add agent, nothing picked',
  render: () => <Setup2Screen {...setup2Props} />,
};

/** No credential yet: the standard names with the reason note (Claude Code picked). */
export const Setup2DefaultAgentFallback: Story = {
  name: 'Setup 2, add agent, no credential yet',
  render: () => <Setup2Screen {...setup2Props} />,
  play: async ({ canvasElement }) => {
    await pickRadio(within(canvasElement), 'Claude Code');
  },
};

/** Claude Code picked with live models: the address field shows. */
export const Setup2AgentClaude: Story = {
  name: 'Setup 2, add agent, Claude Code picked',
  render: () => (
    <Setup2Screen
      {...setup2Props}
      modelLists={{ ...setup2Props.modelLists, claude: liveModels }}
      accepted={{ at: '14:03:02', secretName: 'agentdesk/proj-invoicer-api-claude' }}
    />
  ),
  play: async ({ canvasElement }) => {
    await pickRadio(within(canvasElement), 'Claude Code');
  },
};

/** The board: Codex picked, a sign-in file or an API key, no address field. */
export const Setup2AgentCodex: Story = {
  name: 'Setup 2, add agent, OpenAI Codex picked',
  render: () => <Setup2Screen {...setup2Props} />,
  play: async ({ canvasElement }) => {
    await pickRadio(within(canvasElement), 'OpenAI Codex');
  },
};

/** Codex picked, with the runner size (defaults prefilled) and a read-only Runs at once in place of Concurrent runs. */
const runnerOf = (over: Partial<NonNullable<Setup2Props['runner']>> = {}): NonNullable<Setup2Props['runner']> => ({
  value: { cpuMillicores: 1000, memoryMiB: 2048 },
  maximum: { cpuMillicores: 12000, memoryMiB: 48 * 1024 },
  ...over,
});
export const Setup2AgentCodexRunner: Story = {
  name: 'Setup 2, add agent, runner size',
  ...tall,
  render: () => <Setup2Screen {...setup2Props} runner={runnerOf()} />,
  play: async ({ canvasElement }) => {
    await pickRadio(within(canvasElement), 'OpenAI Codex');
  },
};

/** The runner size was refused: the messages sit under the fields and the typed entry stays. */
export const Setup2AgentCodexRunnerFieldErrors: Story = {
  name: 'Setup 2, add agent, runner size field errors',
  ...tall,
  render: () => (
    <Setup2Screen
      {...setup2Props}
      runner={runnerOf({
        value: { cpuMillicores: 16000, memoryMiB: 0 },
        errors: { cpu: "Runner size is larger than this project's maximum", memory: 'Enter a size above 0.' },
      })}
    />
  ),
  play: async ({ canvasElement }) => {
    await pickRadio(within(canvasElement), 'OpenAI Codex');
  },
};

/** OpenCode picked with its endpoint and key choice: two fields, the endpoint help and the required model. */
export const Setup2AgentOpenCode: Story = {
  name: 'Setup 2, add agent, OpenCode, API endpoint and key',
  ...tall,
  render: () => <Setup2Screen {...setup2Props} />,
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await pickRadio(c, 'OpenCode');
    await pickRadio(c, 'API endpoint and key');
  },
};

/** The board: the test failed; the credential stays saved and "Continue anyway" appears beside Continue. */
export const Setup2AgentRejected: Story = {
  name: 'Setup 2, add agent, the test failed',
  ...tall,
  render: () => (
    <Setup2Screen
      {...setup2Props}
      onContinueAnyway={() => undefined}
      testFailed={{
        status: 'Credential rejected',
        message: 'The provider refused the saved credential. Replace it, then test again.',
      }}
    />
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await pickRadio(c, 'Claude Code');
    await pickRadio(c, 'API key');
  },
};

/** Saving: the progress line and a busy Continue. */
export const Setup2AgentSaving: Story = {
  name: 'Setup 2, add agent, saving',
  render: () => <Setup2Screen {...setup2Props} saving progress="Saving credential..." />,
  play: async ({ canvasElement }) => {
    await pickRadio(within(canvasElement), 'Claude Code');
  },
};

/** Messages under the fields (the API's pointers). */
export const Setup2AgentFieldErrors: Story = {
  name: 'Setup 2, add agent, field errors',
  ...tall,
  render: () => (
    <Setup2Screen
      {...setup2Props}
      errors={{
        credential: 'Paste the token to continue.',
        baseUrl: 'Use a public https address.',
        model: 'Enter a model name.',
        maxConcurrent: 'Enter a whole number from 1 to 10.',
      }}
    />
  ),
  play: async ({ canvasElement }) => {
    await pickRadio(within(canvasElement), 'Claude Code');
  },
};

/** Continue with no agent picked: the message under the cards. */
export const Setup2AgentNoneChosen: Story = {
  name: 'Setup 2, add agent, Continue with nothing picked',
  render: () => <Setup2Screen {...setup2Props} />,
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Continue' }));
  },
};

const workspace = { projectName, repo, plugins: { plugins: setupPlugins.planned } };

/** New optional step between the credential and skills (five steps once it ships). */
export const SetupWorkspace: Story = {
  name: 'Setup, prepare workspace, test passed',
  ...tall,
  render: () => (
    <SetupWorkspaceScreen
      {...workspace}
      script={setupScript}
      test={{
        state: 'passed',
        title: 'Test passed in 2m 41s',
        detail: 'Clone, 2 plugins installed, 1 blocked, setup exited 0. The test workspace stays up 13 more minutes.',
      }}
    />
  ),
};

export const SetupWorkspaceStart: Story = {
  name: 'Setup, prepare workspace, not tested',
  ...tall,
  render: () => <SetupWorkspaceScreen {...workspace} />,
};

export const SetupWorkspaceRunning: Story = {
  name: 'Setup, prepare workspace, test running',
  ...tall,
  render: () => (
    <SetupWorkspaceScreen
      {...workspace}
      script={setupScript}
      test={{ state: 'running', detail: 'Plugins done. Running the setup script, 21s so far.' }}
    />
  ),
};

export const SetupWorkspaceFailed: Story = {
  name: 'Setup, prepare workspace, test failed',
  ...tall,
  render: () => (
    <SetupWorkspaceScreen
      {...workspace}
      script={setupScript}
      test={{
        state: 'failed',
        title: 'Setup failed: exit 1 after 48s',
        detail:
          'dotnet restore could not reach a package feed. Open the terminal to look around; you can still continue.',
      }}
    />
  ),
};

export const Setup3: Story = {
  name: 'Setup 3, skills',
  render: () => (
    <Setup3Screen
      projectName={projectName}
      repo={repo}
      branch="main"
      templates={skillTemplates}
      selected={skillTemplates.map((t) => t.name)}
      commitMessage="Add Agent Desk skills: code-build, code-review"
    />
  ),
};

export const Setup4: Story = {
  name: 'Setup 4, first rule',
  render: () => (
    <Setup4Screen
      projectName={projectName}
      repo={repo}
      rule={rule}
      skills={['code-build', 'code-review']}
      followUp={{ command: 'code-review', target: 'pr', skill: 'code-review', enabled: true }}
      maxRunsPerTicket={agentSettings.maxRunsPerTicket}
      promptPreview={{ state: 'ready', systemLines: promptSystemLines }}
      modelList={liveModels}
      defaultAgentName="Claude"
    />
  ),
};

/** Step 5 is optional: the stepper tags it and the footer offers Skip, which finishes setup without a rule. */
export const Setup4Skip: Story = {
  name: 'Setup 4, first rule, optional with Skip',
  render: () => (
    <Setup4Screen
      projectName={projectName}
      repo={repo}
      rule={rule}
      skills={[]}
      followUp={{ command: 'code-review', target: 'pr', skill: 'code-review', enabled: true }}
      maxRunsPerTicket={agentSettings.maxRunsPerTicket}
      promptPreview={{ state: 'ready', systemLines: promptSystemLines }}
      modelList={liveModels}
      defaultAgentName="Claude"
      onSkip={() => undefined}
    />
  ),
};

/** The first rule as a custom prompt (state of board Setup4; taller so the system lines fit). */
export const Setup4Prompt: Story = {
  name: 'Setup 4, first rule as a custom prompt',
  parameters: { artboardHeight: 1080 },
  globals: viewport(1440, 1080),
  render: () => (
    <Setup4Screen
      projectName={projectName}
      repo={repo}
      rule={{ ...rule, command: 'triage', labels: [], skill: '', kind: 'prompt', prompt: TRIAGE_PROMPT }}
      skills={['code-build', 'code-review']}
      followUp={{ command: 'code-review', target: 'pr', skill: 'code-review', enabled: true }}
      maxRunsPerTicket={agentSettings.maxRunsPerTicket}
      promptPreview={{ state: 'ready', systemLines: promptSystemLines }}
      modelList={liveModels}
      defaultAgentName="Claude"
    />
  ),
};

const readySummary = (trigger: string) => [
  { term: 'Repository', value: <span className="mono">{repo}</span> },
  { term: connectionCopy.triggerTerm, value: trigger },
  { term: 'Agent', value: 'Claude, opus, 30 min limit, 2 at a time' },
  { term: 'Skills', value: <span className="mono">code-build, code-review</span> },
  {
    term: 'Rules',
    value: (
      <>
        <CommandChip>/code-build</CommandChip> on issues labelled user-story; <CommandChip>/code-review</CommandChip> on
        pull requests
      </>
    ),
  },
];

const ready = {
  projectName,
  repo,
  label: { name: 'user-story', color: '#7C8FD8' },
  command: '/code-build',
};

export const SetupReady: Story = {
  name: 'Setup, ready',
  render: () => (
    <SetupReadyScreen
      {...ready}
      lastEvent={{ mode: 'webhook', at: 'ping, 14:01:37' }}
      summary={readySummary(connectionCopy.triggerSummary('webhook'))}
    />
  ),
};

export const SetupReadyWithWarning: Story = {
  name: 'Setup, ready, setup warning',
  render: () => (
    <SetupReadyScreen
      {...ready}
      lastEvent={{ mode: 'webhook', at: 'ping, 14:01:37' }}
      summary={readySummary(connectionCopy.triggerSummary('webhook'))}
      warning={{
        title: 'The last workspace setup test failed',
        detail: 'Runs still start, but setup may fail in them. Open Workspace setup to see the log.',
        href: '#',
      }}
    />
  ),
};

export const SetupReadyPolling: Story = {
  name: 'Setup, ready, polling',
  render: () => (
    <SetupReadyScreen
      {...ready}
      lastEvent={{ mode: 'polling', at: '20s ago' }}
      summary={readySummary(connectionCopy.triggerSummary('polling'))}
    />
  ),
};

export const SetupReadyMixed: Story = {
  name: 'Setup, ready, a trigger per side',
  render: () => (
    <SetupReadyScreen
      {...ready}
      lastEvent={{
        sides: [
          { label: 'Board', text: triggerSideCopy.sideWebhookNoComment },
          { label: 'Repository', text: triggerSideCopy.sideLastChecked('20s ago') },
        ],
      }}
      summary={readySummary(connectionCopy.triggerSummary('webhook')).flatMap((row) =>
        row.term === 'Repository' ? [row, { term: 'Board', value: <span className="mono">ACME (Jira)</span> }] : [row],
      )}
      triggers={[
        { label: 'Repository trigger', value: 'Polling, every 10 min' },
        { label: 'Board trigger', value: 'Webhook' },
      ]}
    />
  ),
  play: async ({ canvasElement }) => {
    const view = within(canvasElement);
    await expect(view.getByText('Repository trigger')).toBeInTheDocument();
    await expect(view.getByText('Board trigger')).toBeInTheDocument();
    await expect(view.queryByText('Trigger')).toBeNull();
    await expect(
      view.getByText(/Board: Webhook set up, no comment yet\. Repository: last checked 20s ago \(polling\)\./),
    ).toBeInTheDocument();
  },
};

export const SetupReadyNoRule: Story = {
  name: 'Setup, ready, no rule',
  render: () => (
    <SetupReadyScreen
      {...ready}
      command={undefined}
      label={undefined}
      lastEvent={{ mode: 'webhook', at: 'ping, 14:01:37' }}
      summary={readySummary(connectionCopy.triggerSummary('webhook'))}
    />
  ),
};

// The wizard in the one shell: the stepper takes the menu slot (the drawer below 1024px) and the page draws its own
// main, with "Exit setup" in the stepper column, or in a header row at the top of the page below 1024px.
const wizardStory = (story: Story): Story => ({
  ...story,
  parameters: { ...story.parameters, shell: true },
});
function WizardFrame({ height = 900, children }: { height?: number; children: ReactNode }) {
  return (
    <ShellFrame
      wizard
      height={height}
      topBar={{
        user,
        crumbs: [{ label: 'Projects', href: '#projects' }, { label: 'New project' }],
        org,
      }}
    >
      {children}
    </ShellFrame>
  );
}
const wizardSkills = (
  <Setup3Screen
    projectName={projectName}
    repo={repo}
    branch="main"
    templates={skillTemplates}
    selected={skillTemplates.map((t) => t.name)}
    commitMessage="Add Agent Desk skills: code-build, code-review"
    exitHref="#projects"
  />
);

export const Setup3ExitSetup: Story = wizardStory({
  name: 'Setup 3, skills, in the shell with Exit setup',
  render: () => <WizardFrame>{wizardSkills}</WizardFrame>,
});

export const Setup3PreviewDialog: Story = wizardStory({
  name: 'Setup 3, skills, template preview dialog',
  render: () => <WizardFrame>{wizardSkills}</WizardFrame>,
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getAllByRole('button', { name: /^Preview / })[0]);
  },
});

export const Setup4ExitSetup: Story = wizardStory({
  name: 'Setup 4, first rule, in the shell with Exit setup',
  render: () => (
    <Setup4Screen
      projectName={projectName}
      repo={repo}
      rule={rule}
      skills={['code-build', 'code-review']}
      followUp={{ command: 'code-review', target: 'pr', skill: 'code-review', enabled: true }}
      maxRunsPerTicket={agentSettings.maxRunsPerTicket}
      promptPreview={{ state: 'ready', systemLines: promptSystemLines }}
      modelList={liveModels}
      defaultAgentName="Claude"
      exitHref="#projects"
    />
  ),
});

export const SetupReadyExitSetup: Story = wizardStory({
  name: 'Setup, ready, in the shell with Exit setup',
  render: () => (
    <SetupReadyScreen
      {...ready}
      lastEvent={{ mode: 'webhook', at: 'ping, 14:01:37' }}
      summary={readySummary(connectionCopy.triggerSummary('webhook'))}
      exitHref="#projects"
    />
  ),
});

// BR-65: the wizard at 390x844 (phone boards). The stepper is in the menu drawer; the page is one column with the
// footer wrapping and the aside under the main column.
const phoneWizard = (story: Story): Story => ({ ...wizardStory(story), globals: story.globals ?? viewport(390, 844) });
const PhoneFrame = ({ height = 844, children }: { height?: number; children: ReactNode }) => (
  <WizardFrame height={height}>{children}</WizardFrame>
);
const openMenu: Story['play'] = async ({ canvasElement }) => {
  await userEvent.click(within(canvasElement).getByRole('button', { name: 'Open menu' }));
};

export const Setup1Phone: Story = phoneWizard({
  name: 'Phone: setup 1, connect repository',
  render: () => (
    <PhoneFrame>
      <Setup1Screen {...setup1} pingAt="14:01:37" exitHref="#projects" />
    </PhoneFrame>
  ),
});
export const Setup2Phone: Story = phoneWizard({
  name: 'Phone: setup 2, add agent, nothing picked',
  render: () => (
    <PhoneFrame>
      <Setup2Screen {...setup2Props} exitHref="#projects" />
    </PhoneFrame>
  ),
});
/** OpenCode with an endpoint and key: the longest form. */
export const Setup2AgentPickedPhone: Story = phoneWizard({
  name: 'Phone: setup 2, OpenCode, API endpoint and key',
  render: () => (
    <PhoneFrame>
      <Setup2Screen {...setup2Props} exitHref="#projects" />
    </PhoneFrame>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await pickRadio(c, 'OpenCode');
    await pickRadio(c, 'API endpoint and key');
  },
});
export const Setup2AgentRejectedPhone: Story = phoneWizard({
  name: 'Phone: setup 2, the test failed, Continue anyway',
  render: () => (
    <PhoneFrame>
      <Setup2Screen
        {...setup2Props}
        exitHref="#projects"
        onContinueAnyway={() => undefined}
        testFailed={{
          status: 'Credential rejected',
          message: 'The provider refused the saved credential. Replace it, then test again.',
        }}
      />
    </PhoneFrame>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await pickRadio(c, 'Claude Code');
    await pickRadio(c, 'API key');
  },
});
export const Setup3Phone: Story = phoneWizard({
  name: 'Phone: setup 3, skills',
  globals: viewport(390, 980),
  render: () => <PhoneFrame height={980}>{wizardSkills}</PhoneFrame>,
});
export const Setup3PhoneDrawer: Story = phoneWizard({
  name: 'Phone: setup 3, skills, stepper drawer open',
  render: () => <PhoneFrame>{wizardSkills}</PhoneFrame>,
  play: openMenu,
});
export const Setup3PreviewDialogPhone: Story = phoneWizard({
  name: 'Phone: setup 3, template preview dialog',
  render: () => <PhoneFrame>{wizardSkills}</PhoneFrame>,
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getAllByRole('button', { name: /^Preview / })[0]);
  },
});
export const Setup4Phone: Story = phoneWizard({
  name: 'Phone: setup 4, first rule',
  render: () => (
    <PhoneFrame>
      <Setup4Screen
        projectName={projectName}
        repo={repo}
        rule={rule}
        skills={['code-build', 'code-review']}
        followUp={{ command: 'code-review', target: 'pr', skill: 'code-review', enabled: true }}
        maxRunsPerTicket={agentSettings.maxRunsPerTicket}
        promptPreview={{ state: 'ready', systemLines: promptSystemLines }}
        modelList={liveModels}
        defaultAgentName="Claude"
        exitHref="#projects"
      />
    </PhoneFrame>
  ),
});
export const SetupReadyPhone: Story = phoneWizard({
  name: 'Phone: setup, ready',
  render: () => (
    <PhoneFrame>
      <SetupReadyScreen
        {...ready}
        lastEvent={{ mode: 'webhook', at: 'ping, 14:01:37' }}
        summary={readySummary(connectionCopy.triggerSummary('webhook'))}
        exitHref="#projects"
      />
    </PhoneFrame>
  ),
});
