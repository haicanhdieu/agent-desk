import { notImplementedPackage, type ProviderManifest, type ProviderPackage } from '@agentdesk/plugin-sdk';

export const trelloManifest: ProviderManifest = {
  id: 'trello',
  contractVersion: '1.0.0',
  displayName: 'Trello',
  logo: null,
  changeRequestLabel: 'Pull request',
  connect: [],
  intake: ['webhook', 'polling'],
  offers: { code: false, board: true, identity: true },
  secretShapes: [],
};

/** Placeholder until the Trello plugin lands: valid manifest, `create()` refuses. */
export const trelloProvider: ProviderPackage = notImplementedPackage(trelloManifest, 'the Trello plugin');
