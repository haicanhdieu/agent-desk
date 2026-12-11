import type { ProviderManifest } from '@agentdesk/plugin-sdk';

export const gitlabManifest: ProviderManifest = {
  id: 'gitlab',
  contractVersion: '2.0.0',
  displayName: 'GitLab',
  logo: null,
  changeRequestLabel: 'Merge request',
  connect: [
    {
      id: 'token',
      label: 'Use a project or group access token',
      description: 'Agent Desk acts with the token you paste, on the projects it can reach.',
      kind: 'form',
      fields: [{ key: 'token', label: 'Access token', type: 'secret' }],
      actsAsPerson: false,
    },
  ],
  intake: ['webhook', 'polling'],
  offers: { code: true, board: true, directory: true },
  secretShapes: ['glpat-[A-Za-z0-9_-]{20,}', 'gloas-[A-Za-z0-9_-]{20,}', 'glrt-[A-Za-z0-9_-]{20,}'],
  webhookSetup: { values: [{ label: 'Events to subscribe to', value: 'Comments' }], usesSecret: true },
  webhookTip:
    'Webhooks need the Maintainer or Owner role on the GitLab project, and GitLab must be able to reach this Agent Desk address.',
  docsUrl: 'https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/connect-gitlab.md',
};
