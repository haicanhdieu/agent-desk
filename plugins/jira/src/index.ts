import { notImplementedPackage, type ProviderManifest, type ProviderPackage } from '@agentdesk/plugin-sdk';

export const jiraManifest: ProviderManifest = {
  id: 'jira',
  contractVersion: '1.0.0',
  displayName: 'Jira',
  logo: null,
  changeRequestLabel: 'Pull request',
  connect: [],
  intake: ['webhook', 'polling'],
  offers: { code: false, board: true, identity: true },
  secretShapes: [],
};

/** Placeholder until the Jira plugin lands: valid manifest, `create()` refuses. */
export const jiraProvider: ProviderPackage = notImplementedPackage(jiraManifest, 'the Jira plugin');
