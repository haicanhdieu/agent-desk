import type { ProviderManifest } from '@agentdesk/plugin-sdk';

export const trelloManifest: ProviderManifest = {
  id: 'trello',
  contractVersion: '1.0.0',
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
        { key: 'apiKey', label: 'API key', type: 'text' },
        { key: 'token', label: 'API token', type: 'secret' },
      ],
      actsAsPerson: false,
    },
  ],
  intake: ['webhook', 'polling'],
  offers: { code: false, board: true, identity: false, directory: true },
  // Trello tokens are 64 hex characters, newer ones with an `ATTA` prefix.
  secretShapes: ['(?:ATTA)?[0-9a-f]{64}'],
  webhookTip:
    "Webhooks need the deployment's own Trello API key and secret (TRELLO_API_KEY, TRELLO_API_SECRET). A pasted key from another app can only poll.",
  docsUrl: 'https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/connect-trello.md',
};
