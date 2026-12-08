import type { ProviderManifest } from '@agentdesk/plugin-sdk';

export const gitlabManifest: ProviderManifest = {
  id: 'gitlab',
  contractVersion: '1.0.0',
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
    {
      id: 'person',
      label: 'Sign in with GitLab',
      description:
        'Agent Desk acts as you after you authorize it on GitLab. Comments and merge requests show your username.',
      kind: 'redirect',
      actsAsPerson: true,
    },
  ],
  intake: ['webhook', 'polling'],
  offers: { code: true, board: true, identity: true },
  secretShapes: ['glpat-[A-Za-z0-9_-]{20,}', 'gloas-[A-Za-z0-9_-]{20,}', 'glrt-[A-Za-z0-9_-]{20,}'],
  webhookTip:
    'Webhooks need the Maintainer or Owner role on the GitLab project, and GitLab must be able to reach this Agent Desk address.',
  docsUrl: 'https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/connect-gitlab.md',
};
