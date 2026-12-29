import { readFileSync } from 'node:fs';
import type { ProviderManifest } from '@agentdesk/plugin-sdk';

const guide = (file: string): string => readFileSync(new URL(`../docs/user-guides/${file}`, import.meta.url), 'utf8');

export const jiraManifest: ProviderManifest = {
  id: 'jira',
  contractVersion: '2.21.0',
  displayName: 'Jira',
  // simple-icons 13.21.0 "jira" (https://cdn.jsdelivr.net/npm/simple-icons@13.21.0/icons/jira.svg), CC0.
  logo: {
    viewBox: '0 0 24 24',
    paths: [
      'M11.571 11.513H0a5.218 5.218 0 0 0 5.232 5.215h2.13v2.057A5.215 5.215 0 0 0 12.575 24V12.518a1.005 1.005 0 0 0-1.005-1.005zm5.723-5.756H5.736a5.215 5.215 0 0 0 5.215 5.214h2.129v2.058a5.218 5.218 0 0 0 5.215 5.214V6.758a1.001 1.001 0 0 0-1.001-1.001zM23.013 0H11.455a5.215 5.215 0 0 0 5.215 5.215h2.129v2.057A5.215 5.215 0 0 0 24 12.483V1.005A1.001 1.001 0 0 0 23.013 0Z',
    ],
  },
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
      guide: guide('connect-jira.md'),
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
