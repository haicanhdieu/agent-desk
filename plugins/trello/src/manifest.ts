import type { ProviderManifest } from '@agentdesk/plugin-sdk';

export const trelloManifest: ProviderManifest = {
  id: 'trello',
  contractVersion: '2.3.0',
  displayName: 'Trello',
  logo: null,
  // Trello is a board only; the label is required by the manifest but never shown for a Trello side.
  changeRequestLabel: 'Pull request',
  connect: [
    {
      id: 'key',
      label: 'Use an API key and token',
      description: 'Agent Desk acts with the key and token you paste, on the boards that token can reach.',
      kind: 'form',
      fields: [
        {
          key: 'apiKey',
          label: 'API key',
          type: 'text',
          help: 'In your Trello app, open Trello Auth and copy the API key.',
          link: { label: "Open Trello's app page", url: 'https://trello.com/apps/admin' },
          messages: { invalid: 'Trello refused this API key.' },
        },
        {
          key: 'apiSecret',
          label: 'API secret',
          type: 'secret',
          help: "The Secret on the same page. Agent Desk uses it to check Trello's deliveries.",
        },
        {
          key: 'token',
          label: 'API token',
          type: 'secret',
          help: 'Not the Secret. Create it for the API key above, select Allow, and paste it here.',
          // Read and write, no expiry; the link carries the (public) key only, never a token.
          link: {
            label: 'Create token on Trello',
            url: 'https://trello.com/1/authorize?key={apiKey}&name=Agent%20Desk&scope=read,write&expiration=never&response_type=token',
          },
          messages: {
            invalid: 'Trello refused this token. Create it with Create token on Trello; the Secret is not the token.',
          },
        },
      ],
      actsAsPerson: false,
      origin: {
        label: 'Allowed origin',
        help: "Trello asks for it when you create the app. Add it to the app's allowed origins.",
      },
      messages: {
        refused: {
          title: 'Trello refused the key or token',
          body: 'Check both values. The Secret is not the token.',
        },
      },
    },
  ],
  intake: ['webhook', 'polling'],
  offers: { code: false, board: true, directory: true },
  // Trello tokens are 64 hex characters, newer ones with an `ATTA` prefix.
  secretShapes: ['(?:ATTA)?[0-9a-f]{64}'],
  webhookSetup: {
    values: [],
    usesSecret: false,
    managed: { listensFor: 'card comments' },
  },
  webhookTip: 'Webhooks need a public address Trello can reach. Create one with Configure webhook on Connections.',
  docsUrl: 'https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/connect-trello.md',
};
