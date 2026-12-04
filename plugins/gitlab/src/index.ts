import { notImplementedPackage, type ProviderManifest } from '@agentdesk/plugin-sdk';

export const gitlabManifest: ProviderManifest = {
  id: 'gitlab',
  contractVersion: '1.0.0',
  displayName: 'GitLab',
  logo: null,
  changeRequestLabel: 'Merge request',
  connect: [
    {
      id: 'token',
      label: 'Use an access token',
      description: 'Agent Desk acts with the token you paste, on the projects it can reach.',
      kind: 'form',
      fields: [
        { key: 'baseUrl', label: 'GitLab URL', type: 'url', example: 'https://gitlab.com' },
        { key: 'token', label: 'Access token', type: 'secret' },
      ],
      actsAsPerson: false,
    },
  ],
  intake: ['webhook', 'polling'],
  offers: { code: true, board: true, identity: true },
  secretShapes: ['glpat-[A-Za-z0-9_-]{20,}'],
};

/** Placeholder until the GitLab plugin tasks replace it. */
export const gitlabProvider = notImplementedPackage(gitlabManifest, 'Task 10 and Task 11');
