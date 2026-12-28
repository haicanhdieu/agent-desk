import type { ProviderManifest } from '@agentdesk/plugin-sdk';

export const fakeManifest: ProviderManifest = {
  id: 'fake',
  contractVersion: '2.19.0',
  displayName: 'Fake',
  logo: null,
  changeRequestLabel: 'Pull request',
  connect: [
    {
      id: 'app',
      label: 'App install',
      description: 'Agent Desk acts as an app on the repositories you choose.',
      kind: 'redirect',
      actsAsPerson: false,
      setup: [
        { key: 'appId', label: 'App ID', type: 'text', pattern: '^[0-9]+$' },
        { key: 'privateKey', label: 'Private key', type: 'secret-file', accept: '.pem' },
      ],
    },
    {
      id: 'token',
      label: 'Pasted token',
      description: 'Agent Desk acts with the token you paste.',
      kind: 'form',
      fields: [{ key: 'token', label: 'Token', type: 'secret' }],
      actsAsPerson: false,
      personCredential: true,
    },
  ],
  intake: ['webhook', 'polling'],
  offers: { code: true, board: true, directory: true },
  secretShapes: ['fake-secret-[A-Za-z0-9]+'],
  webhookSetup: { values: [{ label: 'Events to subscribe to', value: 'Fake comments' }], usesSecret: true },
  webhookTip: 'Test provider: webhooks work when the deployment sets FAKE_WEBHOOK_SECRET.',
  docsUrl: 'https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/local-dev.md',
};

export const fakeBoardManifest: ProviderManifest = {
  id: 'fake-board',
  contractVersion: '2.4.0',
  displayName: 'Fake board',
  logo: null,
  changeRequestLabel: 'Change request',
  connect: [
    {
      id: 'token',
      label: 'Use an API token',
      description: 'Agent Desk acts with the token you paste.',
      kind: 'form',
      fields: [
        { key: 'siteUrl', label: 'Site URL', type: 'url', example: 'https://fake-board.example.test' },
        { key: 'token', label: 'API token', type: 'secret' },
      ],
      actsAsPerson: false,
    },
  ],
  intake: ['webhook', 'polling'],
  offers: { code: false, board: true, directory: true },
  secretShapes: ['fake-secret-[A-Za-z0-9]+'],
  webhookSetup: {
    values: [{ label: 'Events to subscribe to', value: 'Fake board comments' }],
    usesSecret: true,
    managed: { listensFor: 'fake board comments' },
  },
};
