import type { WebhookNotReady } from '@agentdesk/contracts';
import type { ConnectionStatus, ConnectionWarning, PollInterval, TriggerMode } from './types';

/** The reasons a webhook cannot be offered that the copy words: the contract's two, and the older ones still in use. */
export type WebhookReasonKey =
  | WebhookNotReady
  | 'no_permission'
  | 'key_not_deployment'
  | 'secret_missing'
  | 'reauth'
  | 'not_found'
  | 'rate_limited'
  | 'conflict'
  | 'unavailable';

// Trigger mode (webhook or polling) and connection status. Every user-facing string for this
// lives here so it is easy to keep in step with design/prototype (Setup1, Setup1Polling,
// Setup1PollingOk, SetupReady, Projects, RunsProblems, DeskAgentGitHub) and the PRD.

export const pollIntervals: PollInterval[] = ['5 min', '10 min', '15 min', '30 min'];
/** The minimum is also the default. */
export const DEFAULT_POLL_INTERVAL: PollInterval = '5 min';

/** "5 min" -> "5 minutes", for sentences. */
const minutes = (interval: PollInterval) => interval.replace(' min', ' minutes');

/** Shown where no provider's display name is at hand (fixtures, stories); screens take the name from `ProviderDto.displayName`. */
export const DEFAULT_PROVIDER_NAME = 'GitHub';

/** The strings that name the code host's provider, for the given display name. */
export const providerCopy = (provider: string) => ({
  webhookDescription: `Near-instant. ${provider} must reach Agent Desk at a public URL.`,
  // Setup step 1: the signed-in account's token is no longer accepted.
  reconnectTitle: `${provider} needs you to sign in again`,
  reconnectBody: `Agent Desk can no longer use your ${provider} sign-in to look up the repositories you can reach. Sign in with ${provider} again, then you come back to this step.`,
  reconnectAction: `Reconnect ${provider}`,
  pingReceivedBody: `${provider} can reach Agent Desk. Comments on this repository will arrive within seconds.`,
  pingHelpBody: `On a local cluster ${provider} cannot reach you. Choose Polling instead, or start the webhook relay and press`,
  pollingCostTitle: `Polling and the ${provider} rate limit`,
  pollingCostBody: `Each check is one request per repository, so 12 an hour at 5 min. ${provider} gives the app 5,000 an hour, and a check with no new comments does not count.`,
  webhookSilentTitle: (since: string) => `No webhooks from ${provider} since ${since}`,
  webhookSilentBody: `Comments posted since then have not started runs. The last delivery attempt failed with HTTP 502 at the relay. Start the webhook relay and redeliver missed events from the app settings in ${provider}, or switch this project to polling, which needs no public URL.`,
  reinstallHint: `Reinstall the ${provider} App or give it access to this repository again.`,
});

const defaultProviderCopy = providerCopy(DEFAULT_PROVIDER_NAME);

export const connectionCopy = {
  // Setup step 1: the mode choice.
  modeLabel: 'How Agent Desk hears about new comments',
  modes: {
    webhook: { title: 'Webhook', description: defaultProviderCopy.webhookDescription },
    polling: { title: 'Polling', description: 'Works without a public URL. Runs start up to one interval later.' },
  } satisfies Record<TriggerMode, { title: string; description: string }>,
  intervalLabel: 'Check every',
  reconnectTitle: defaultProviderCopy.reconnectTitle,
  reconnectBody: defaultProviderCopy.reconnectBody,
  reconnectAction: defaultProviderCopy.reconnectAction,
  modeLaterHelp: 'You can change the mode later in project settings.',
  continueAfterCheck: 'Available after the first check',

  // Setup step 1, webhook: ping banner and the aside help.
  pingReceived: (at: string) => `Webhook ping received at ${at}`,
  pingReceivedBody: defaultProviderCopy.pingReceivedBody,
  pingHelpTitle: 'If the ping does not arrive',
  pingHelpBody: defaultProviderCopy.pingHelpBody,
  pingHelpCheckAgain: 'Check again',
  pingHelpTail: '. Until then this step shows "Waiting for webhook ping".',

  // Setup step 1, polling: first check, success, failure and the aside help.
  pollingChecking: 'Checking issue comments for the first time',
  pollingCheckingBody: 'No webhook or relay needed. This takes a few seconds.',
  pollingChecked: (interval: PollInterval, ago: string) => `Polling every ${interval} · last checked ${ago}`,
  pollingCheckedBody: (interval: PollInterval) =>
    `Agent Desk can read comments on this repository. A new command starts a run within ${minutes(interval)}.`,
  pollingCostTitle: defaultProviderCopy.pollingCostTitle,
  pollingCostBody: defaultProviderCopy.pollingCostBody,

  // Project connection status (Projects list, project switcher, Desk side nav).
  connected: 'Connected',
  webhookSilent: (age: string) => `No webhooks for ${age}`,
  polling: (interval: PollInterval) => `Polling every ${interval}`,
  pollingFailed: (reason: string) => `Polling failed: ${reason}`,
  pollingFailedBody: 'Agent Desk keeps trying on its own. Comments posted meanwhile start runs once a check succeeds.',
  reasons: {
    tokenRevoked: 'token revoked',
    rateLimited: (minutes: number) => `rate limited, retry in ${minutes} min`,
  },
  menuWarning: { webhook: 'webhooks', polling: 'polling' } satisfies Record<TriggerMode, string>,

  // Project settings (Desk, Agent & settings).
  triggerModeTerm: 'Trigger mode',
  triggerModeHelp: 'Webhook is near-instant. Polling works without a public URL; runs start up to one interval later.',
  lastEventTerm: 'Last event',
  lastCheckedTerm: 'Last checked',
  nextCheckTerm: 'Next check',

  // Actions.
  switchToPolling: 'Switch to polling',
  retryNow: 'Retry now',
  checkNow: 'Check now',
  checking: 'Checking…',
  checkAgain: 'Check again',
  connectionDetails: 'Connection details',

  // Setup ready: what was heard last, and the summary row.
  listeningTitle: 'Listening for your first command',
  listeningBody: 'This page opens the run as soon as it starts.',
  lastEvent: (at: string) => `Last event: ${at} (webhook)`,
  lastChecked: (at: string) => `Last checked: ${at} (polling)`,
  triggerTerm: 'Trigger',
  triggerSummary: (mode: TriggerMode, interval: PollInterval = DEFAULT_POLL_INTERVAL) =>
    mode === 'webhook' ? 'Webhook' : `Polling every ${interval}`,
} as const;

/** What a webhook side is called in a sentence. */
export type SideNoun = 'repository' | 'board';

/**
 * Why a webhook is not on a side and what to do about it, by `WebhookReason`. `reason` finishes the sentence
 * "Webhook is not available for this connection: {reason}"; the full stop is added where it is drawn.
 */
export function webhookReasonCopy(
  reason: WebhookReasonKey,
  noun: SideNoun,
  provider: string,
): { reason: string; fix: string } {
  switch (reason) {
    case 'no_permission':
      return {
        reason: `the account cannot add webhooks to this ${noun}`,
        fix: 'Reconnect with an account that can, or use Polling.',
      };
    case 'key_not_deployment':
      return {
        reason: "the key is not this deployment's key",
        fix: "Reconnect with the deployment's key, or use Polling.",
      };
    case 'not_configured':
      return {
        reason: 'the webhook is not configured for this connection',
        fix: 'Configure it from the connection menu, or use Polling.',
      };
    case 'secret_missing':
    case 'deployment_not_ready':
      return {
        reason: 'webhooks are not set up on this deployment',
        fix: 'Ask your operator to set them up, or use Polling.',
      };
    case 'reauth':
      return { reason: 'the sign-in expired', fix: 'Reconnect, then try again.' };
    case 'not_found':
      return {
        reason: `${provider} could not find this ${noun}`,
        fix: 'Check it still exists and the account can see it, or use Polling.',
      };
    case 'rate_limited':
      return { reason: `${provider} is limiting requests`, fix: 'Try again in a few minutes, or use Polling.' };
    case 'conflict':
    case 'unavailable':
      return { reason: `${provider} refused to add a webhook`, fix: 'Try again later, or use Polling.' };
  }
}

/** The per-side copy of the Repository and board tab (spec "Copy"). */
export const triggerSideCopy = {
  repositoryLabel: 'Repository trigger mode',
  boardLabel: 'Board trigger mode',
  sameConnectionHelp:
    'Covers the repository and the board. Webhook is near-instant. Polling works without a public URL; runs start up to one interval later.',
  modeHelp:
    'Webhook is near-instant. Polling works without a public URL; runs start up to one interval later. Only the chosen mode starts runs.',
  unavailable: (reason: string) => `Webhook is not available for this connection: ${reason}.`,
  settingUp: 'Setting up the webhook…',
  setupFailed: (reason: string) => `Could not set up the webhook: ${reason}.`,
  lastFailure: (reason: string) => `Last webhook setup failed: ${reason}.`,
  checking: 'Checking the webhook…',
  appLevel: (noun: SideNoun) => `Delivered by the app; this ${noun} needs no webhook of its own.`,
  warningTitle: (provider: string) => `No webhook on ${provider}`,
  warningBody: (noun: SideNoun, reason: string, fix: string, tip?: string) =>
    [`Comments on this ${noun} do not start runs.`, `${reason.charAt(0).toUpperCase()}${reason.slice(1)}.`, fix, tip]
      .filter(Boolean)
      .join(' '),
  setupGuide: 'Setup guide',
  // The (i) beside a disabled Webhook option, and the shared-connection hint.
  webhookTipLabel: 'Why is Webhook off?',
  webhookTip: {
    not_configured:
      "Webhook is not ready. Configure it from the connection's menu on the Connections page: Configure webhook.",
    deployment_not_ready: 'Webhooks are not set up on this deployment. Ask your operator, or use Polling.',
  } satisfies Record<WebhookNotReady, string>,
  sharedConnectionHint: 'Repository and board share this connection, so the change applies to both.',
  webhookNotConfiguredError: 'Webhook is not configured for this connection yet. Configure it first, or use Polling.',
  checkNowCaption: 'Checks only the sides on Polling.',
  lastEventNone: 'none yet',
  loading: { repository: 'Loading the repository connection', board: 'Loading the board connection' },
  loadError: 'Could not load the connection. Try again.',
  pollingReadOnly: (interval: PollInterval) => `Polling · check every ${interval}`,
  webhookReadOnly: 'Webhook',
  webhookNotReady: 'Webhook is not ready.',

  // Setup step 1: a mode group per side.
  setupModeLabel: {
    both: connectionCopy.modeLabel,
    code: `${connectionCopy.modeLabel} on the repository`,
    board: `${connectionCopy.modeLabel} on the board`,
  },
  setupModeHelp: 'Only the modes this connection can use are listed.',
  settingUpOn: (provider: string) => `Setting up webhooks on ${provider}`,
  waitingForFirstComment: 'Waiting for the first comment',
  webhookSetUp: 'Webhook set up. Waiting for the first comment.',
  firstCommentReceived: (at: string) => `First comment received at ${at}`,
  firstCommentReceivedBody: 'The run starts now.',

  // Setup ready: a trigger row and a listening line per side.
  repositoryTriggerTerm: 'Repository trigger',
  boardTriggerTerm: 'Board trigger',
  sideWebhookNoComment: 'Webhook set up, no comment yet',
  sideNoWebhook: 'no webhook',
  sideLastChecked: (at: string) => `last checked ${at} (polling)`,
  sideListening: (side: string, text: string) => `${side}: ${text}.`,
} as const;

/** Ready-made statuses for the mocks and stories. */
export const connections = {
  webhookOk: { mode: 'webhook', tone: 'ok', text: connectionCopy.connected },
  webhookSilent: { mode: 'webhook', tone: 'warn', text: connectionCopy.webhookSilent('2 days') },
  pollingOk: { mode: 'polling', tone: 'ok', text: connectionCopy.polling(DEFAULT_POLL_INTERVAL) },
  pollingRevoked: {
    mode: 'polling',
    tone: 'err',
    text: connectionCopy.pollingFailed(connectionCopy.reasons.tokenRevoked),
  },
  pollingRateLimited: {
    mode: 'polling',
    tone: 'err',
    text: connectionCopy.pollingFailed(connectionCopy.reasons.rateLimited(5)),
  },
} satisfies Record<string, ConnectionStatus>;

/** Short warning in the project switcher, or undefined when the connection is fine. */
export function menuWarning(c: ConnectionStatus): string | undefined {
  return c.tone === 'ok' ? undefined : connectionCopy.menuWarning[c.mode];
}

/** Banners above the runs list when commands may be missed, naming the given provider. */
export const connectionWarningsFor = (provider: string) => {
  const copy = providerCopy(provider);
  return {
    webhookSilent: {
      tone: 'err',
      icon: 'warning',
      title: copy.webhookSilentTitle('11:42'),
      body: copy.webhookSilentBody,
      actions: [
        { label: connectionCopy.switchToPolling, href: '/desk/agent?tab=github', variant: 'primary' },
        { label: connectionCopy.checkAgain, icon: 'refresh' },
        { label: connectionCopy.connectionDetails, href: '/desk/agent?tab=github', variant: 'ghost' },
      ],
    },
    pollingFailed: {
      tone: 'err',
      icon: 'warning',
      title: connectionCopy.pollingFailed(connectionCopy.reasons.tokenRevoked),
      body: `The last good check was at 11:42. ${connectionCopy.pollingFailedBody} ${copy.reinstallHint}`,
      actions: [
        { label: connectionCopy.retryNow, icon: 'refresh' },
        { label: connectionCopy.connectionDetails, href: '/desk/agent?tab=github', variant: 'ghost' },
      ],
    },
  } satisfies Record<string, ConnectionWarning>;
};

export const connectionWarnings = connectionWarningsFor(DEFAULT_PROVIDER_NAME);

/** What a project's connection is used for: the sections it serves (Repository, Board). */
export function usedForLabel(usedBy: { code: boolean; board: boolean }): string {
  if (usedBy.code && usedBy.board) return 'Repository and board';
  if (usedBy.code) return 'Repository';
  if (usedBy.board) return 'Board';
  return 'Not used';
}

/** The copy of the Disconnect and Clear confirm dialogs (spec "Copy"). */
export const disconnectCopy = {
  disconnectTitle: (provider: string) => `Disconnect ${provider}?`,
  clearTitle: { code: 'Clear the repository?', board: 'Clear the board?' },
  clearBody: 'The connection stays on Connections.',
  body: (serves: { code: boolean; board: boolean }) => {
    if (serves.code && serves.board) return "It serves this project's repository and board. Both will be cleared.";
    if (serves.code) return "It serves this project's repository. It will be cleared.";
    if (serves.board) return "It serves this project's board. It will be cleared.";
    return "It is not used by this project's repository or board.";
  },
  webhookNote:
    "Agent Desk cannot remove old webhooks at the provider. Delete the old webhook in the provider's settings.",
  webhookChecking: 'Checking whether this connection uses a webhook…',
  webhookCheckFailed: 'Agent Desk could not check whether this connection uses a webhook. Close this and try again.',
  refusal: (runs: number) =>
    `${runs} runs are still in progress. Wait for them to finish or stop them, then try again.`,
  viewRuns: 'View runs in progress',
} as const;

/** Notices on a project's runs about its repository and board (spec "Copy"). */
export const projectNoticeCopy = {
  askAdmin: 'Ask an admin of this project to fix it.',
  no_repository: { title: 'No repository connected', body: 'No repository set. Runs cannot start.' },
  no_board: { title: 'No board connected', body: 'No board set. No tickets will be picked up.' },
  git_access: {
    title: 'Git access needs reconnecting',
    body: 'The repository connection no longer works. Project admins can fix it.',
  },
} as const;

/** The empty picker of a side (spec "Copy"). */
export const sidePickerCopy = {
  code: { noun: 'repository', plural: 'repositories', label: 'Repository', empty: 'No repositories found' },
  board: { noun: 'board', plural: 'boards', label: 'Board', empty: 'No boards found' },
} as const;
