import { notImplementedPackage, type ProviderManifest } from '@agentdesk/plugin-sdk';

export const githubManifest: ProviderManifest = {
  id: 'github',
  contractVersion: '1.0.0',
  displayName: 'GitHub',
  logo: null,
  changeRequestLabel: 'Pull request',
  connect: [
    {
      id: 'app',
      label: 'Install the GitHub App',
      description: 'Agent Desk acts as an app on the repositories you choose. Best for teams.',
      kind: 'redirect',
      actsAsPerson: false,
    },
    {
      id: 'token',
      label: 'Use a personal access token',
      description: 'Agent Desk acts as you. Comments and pull requests show your login.',
      kind: 'form',
      fields: [{ key: 'token', label: 'Personal access token', type: 'secret' }],
      actsAsPerson: false,
    },
  ],
  intake: ['webhook', 'polling'],
  offers: { code: true, board: true, identity: true },
  secretShapes: ['gh[pousr]_[A-Za-z0-9]{36,}', 'github_pat_[A-Za-z0-9_]{22,}'],
};

/** Placeholder until the GitHub plugin tasks replace it. */
export const githubProvider = notImplementedPackage(githubManifest, 'Task 6 and Task 7');
