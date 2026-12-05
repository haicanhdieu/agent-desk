import type { ConnectionStatus, ConnectionWarning, PollInterval, TriggerMode } from './types';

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
