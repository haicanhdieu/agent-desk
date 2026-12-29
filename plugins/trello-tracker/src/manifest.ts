import { readFileSync } from 'node:fs';
import type { ProviderManifest } from '@agentdesk/plugin-sdk';

const guide = (file: string): string => readFileSync(new URL(`../docs/user-guides/${file}`, import.meta.url), 'utf8');

export const trelloManifest: ProviderManifest = {
  id: 'trello',
  contractVersion: '2.21.0',
  displayName: 'Trello',
  // simple-icons 13.21.0 "trello" (https://cdn.jsdelivr.net/npm/simple-icons@13.21.0/icons/trello.svg), CC0.
  logo: {
    viewBox: '0 0 24 24',
    paths: [
      'M21.147 0H2.853A2.86 2.86 0 000 2.853v18.294A2.86 2.86 0 002.853 24h18.294A2.86 2.86 0 0024 21.147V2.853A2.86 2.86 0 0021.147 0zM10.34 17.287a.953.953 0 01-.953.953h-4a.954.954 0 01-.954-.953V5.38a.953.953 0 01.954-.953h4a.954.954 0 01.953.953zm9.233-5.467a.944.944 0 01-.953.947h-4a.947.947 0 01-.953-.947V5.38a.953.953 0 01.953-.953h4a.954.954 0 01.953.953z',
    ],
  },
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
      guide: guide('connect-trello.md'),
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
