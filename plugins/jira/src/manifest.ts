import type { ProviderManifest } from '@agentdesk/plugin-sdk';

export const jiraManifest: ProviderManifest = {
  id: 'jira',
  contractVersion: '1.0.0',
  displayName: 'Jira',
  logo: null,
  // Jira has no code side; the label is never shown for a board-only provider.
  changeRequestLabel: 'Pull request',
  connect: [
    {
      id: 'token',
      label: 'Use an Atlassian API token',
      description:
        'Agent Desk acts with the email and API token you paste, on the Jira projects that account can reach.',
      kind: 'form',
      fields: [
        { key: 'site', label: 'Jira site', type: 'url', example: 'https://your-team.atlassian.net' },
        { key: 'email', label: 'Account email', type: 'text' },
        { key: 'apiToken', label: 'API token', type: 'secret' },
      ],
      actsAsPerson: false,
    },
    {
      id: 'person',
      label: 'Sign in with Atlassian',
      description: 'Agent Desk acts as you after you authorize it on Atlassian. Comments show your name.',
      kind: 'redirect',
      actsAsPerson: true,
    },
  ],
  intake: ['webhook', 'polling'],
  offers: { code: false, board: true, identity: true },
  secretShapes: ['ATATT3[A-Za-z0-9_=-]{20,}'],
  webhookTip: 'Webhooks need a Jira account that is allowed to create webhooks (Jira admin).',
  docsUrl: 'https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/connect-jira.md',
};
