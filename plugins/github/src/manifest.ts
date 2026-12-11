import type { ProviderManifest } from '@agentdesk/plugin-sdk';

export const githubManifest: ProviderManifest = {
  id: 'github',
  contractVersion: '2.1.0',
  displayName: 'GitHub',
  logo: null,
  changeRequestLabel: 'Pull request',
  connect: [
    {
      id: 'app',
      label: 'GitHub App',
      description: 'This project uses its own GitHub App. You enter its App ID, slug and private key, then install it.',
      kind: 'redirect',
      actsAsPerson: false,
      setup: [
        {
          key: 'appId',
          label: 'App ID',
          type: 'text',
          pattern: '^[0-9]+$',
          messages: { required: 'Enter the numeric App ID.', invalid: 'Enter the numeric App ID.' },
        },
        {
          key: 'slug',
          label: 'App slug',
          type: 'text',
          messages: { required: 'Enter the App slug.', mismatch: 'This slug does not match the App ID.' },
        },
        {
          key: 'privateKey',
          label: 'Private key',
          type: 'secret-file',
          accept: '.pem',
          maxBytes: 16384,
          pattern: '-----BEGIN (RSA )?PRIVATE KEY-----[\\s\\S]+-----END (RSA )?PRIVATE KEY-----',
          messages: {
            required: 'Choose the private key file (.pem) for this App.',
            invalid: 'This file is not a PEM private key. Choose the .pem file GitHub gave you.',
          },
        },
        { key: 'clientId', label: 'Client ID', type: 'text', optional: true },
        { key: 'clientSecret', label: 'Client secret', type: 'secret', optional: true },
      ],
    },
    {
      id: 'token',
      label: 'Personal access token',
      description: 'Agent Desk acts as you. Comments and pull requests show your login.',
      kind: 'form',
      fields: [{ key: 'token', label: 'Personal access token', type: 'secret' }],
      actsAsPerson: false,
    },
  ],
  intake: ['webhook', 'polling'],
  offers: { code: true, board: true, directory: true },
  secretShapes: ['gh[pousr]_[A-Za-z0-9]{36,}', 'github_pat_[A-Za-z0-9_]{22,}'],
  webhookTip:
    "Webhooks need admin rights on the repository. For the project's App, set its webhook up from Configure webhook on the connection.",
  webhookSetup: {
    values: [
      { label: 'Content type', value: 'application/json' },
      { label: 'Events to subscribe to', value: 'Issue comments' },
    ],
    usesSecret: true,
  },
  docsUrl: 'https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/connect-github-app-local.md',
};
