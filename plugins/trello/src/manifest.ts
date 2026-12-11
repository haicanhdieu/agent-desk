import type { ProviderManifest } from '@agentdesk/plugin-sdk';

export const trelloManifest: ProviderManifest = {
  id: 'trello',
  contractVersion: '2.0.0',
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
  offers: { code: false, board: true, directory: true },
  // Trello tokens are 64 hex characters, newer ones with an `ATTA` prefix.
  secretShapes: ['(?:ATTA)?[0-9a-f]{64}'],
  webhookSetup: {
    values: [],
    steps: [
      "Open the Trello API key page and note the deployment's key (the one set as TRELLO_API_KEY). Only that key can sign deliveries.",
      'Create a token with read and write access for that key.',
      'Send POST https://api.trello.com/1/tokens/<your token>/webhooks/?key=<your key> with callbackURL set to the Webhook URL above, idModel set to your board id, and description set to Agent Desk.',
      'Trello signs deliveries itself, so there is no secret to enter here.',
    ],
    usesSecret: false,
  },
  webhookTip:
    "Webhooks need the deployment's own Trello API key and secret (TRELLO_API_KEY, TRELLO_API_SECRET). A pasted key from another app can only poll.",
  docsUrl: 'https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/connect-trello.md',
};
