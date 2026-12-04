import { notImplementedPackage, type ProviderManifest } from '@agentdesk/plugin-sdk';

export const fakeManifest: ProviderManifest = {
  id: 'fake',
  contractVersion: '1.0.0',
  displayName: 'Fake',
  logo: null,
  changeRequestLabel: 'Pull request',
  connect: [
    {
      id: 'app',
      label: 'Install the fake app',
      description: 'Agent Desk acts as an app on the repositories you choose.',
      kind: 'redirect',
      actsAsPerson: false,
    },
    {
      id: 'token',
      label: 'Use a pasted token',
      description: 'Agent Desk acts with the token you paste.',
      kind: 'form',
      fields: [{ key: 'token', label: 'Token', type: 'secret' }],
      actsAsPerson: false,
    },
    {
      id: 'person',
      label: 'Connect as yourself',
      description: 'Agent Desk acts as you.',
      kind: 'redirect',
      actsAsPerson: true,
    },
  ],
  intake: ['webhook', 'polling'],
  offers: { code: true, board: true, identity: true },
  secretShapes: ['fake-secret-[A-Za-z0-9]+'],
};

export const fakeBoardManifest: ProviderManifest = {
  id: 'fake-board',
  contractVersion: '1.0.0',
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
  offers: { code: false, board: true, identity: true },
  secretShapes: ['fake-secret-[A-Za-z0-9]+'],
};

/** Placeholders until the fake plugin tasks replace them. */
export const fakeProvider = notImplementedPackage(fakeManifest, 'Task 8 and Task 9');
export const fakeBoardProvider = notImplementedPackage(fakeBoardManifest, 'Task 9');
