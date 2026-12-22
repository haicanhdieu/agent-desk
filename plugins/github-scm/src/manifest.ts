import type { ProviderManifest } from '@agentdesk/plugin-sdk';

export const githubManifest: ProviderManifest = {
  id: 'github',
  contractVersion: '2.1.0',
  displayName: 'GitHub',
  // simple-icons 13.21.0 "github" (https://cdn.jsdelivr.net/npm/simple-icons@13.21.0/icons/github.svg), CC0.
  logo: {
    viewBox: '0 0 24 24',
    paths: [
      'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12',
    ],
  },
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
      personCredential: true,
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
