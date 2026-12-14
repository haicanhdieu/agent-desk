import type { ProviderManifest } from '@agentdesk/plugin-sdk';

export const jiraManifest: ProviderManifest = {
  id: 'jira',
  contractVersion: '2.4.0',
  displayName: 'Jira',
  logo: null,
  // Jira has no code side; the label is never shown for a board-only provider.
  changeRequestLabel: 'Pull request',
  connect: [
    {
      id: 'token',
      label: 'Use an Atlassian API token',
      description: 'Agent Desk acts as the account that owns the token, on the Jira projects that account can reach.',
      kind: 'form',
      fields: [
        {
          key: 'site',
          label: 'Jira site',
          type: 'url',
          example: 'https://your-team.atlassian.net',
          help: 'The address you open Jira at, like https://your-team.atlassian.net. No path.',
          messages: {
            required: 'Enter your Jira site address.',
            invalid: 'Enter your Atlassian Cloud address, like https://your-team.atlassian.net, with no path or port.',
          },
        },
        {
          key: 'email',
          label: 'Account email',
          type: 'text',
          example: 'you@example.com',
          help: 'The email of the Atlassian account that owns the token.',
          messages: { required: 'Enter the account email.' },
        },
        {
          key: 'apiToken',
          label: 'API token',
          type: 'secret',
          help: 'Create it in your Atlassian account. A scoped token works too: it needs read:jira-work, read:jira-user and write:jira-work (read issues and people, add comments).',
          link: {
            label: 'Create an API token',
            url: 'https://id.atlassian.com/manage-profile/security/api-tokens',
          },
          messages: {
            required: 'Enter the API token.',
            invalid: 'Jira refused the email or token. Check both; Jira does not say which one is wrong.',
          },
        },
      ],
      actsAsPerson: false,
      messages: {
        refused: {
          title: 'Jira would not let this account in',
          body: 'The account lacks permission or is locked. Sign in to Jira once in a browser, then try again.',
        },
      },
    },
  ],
  intake: ['webhook', 'polling'],
  offers: { code: false, board: true, directory: true },
  secretShapes: ['ATATT3[A-Za-z0-9_=-]{20,}'],
  webhookSetup: {
    values: [
      { label: 'Events', value: 'Comment created' },
      { label: 'JQL filter (optional)', value: 'project = <KEY>' },
    ],
    steps: [
      "In Jira, open Settings > System > WebHooks (or your project's automation) and create a webhook.",
      'Paste the Webhook URL above into URL, and under Events tick only Comment created.',
      'Optionally narrow it with the JQL filter above, using your project key.',
      'Paste the secret below into Secret, save the webhook in Jira, then select Save here.',
    ],
    usesSecret: true,
  },
  webhookTip:
    'Creating a webhook in Jira needs the Administer Jira permission. Agent Desk cannot create it for you: you set it up by hand with Configure webhook.',
  docsUrl: 'https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/connect-jira.md',
};
