import type { ProviderDto } from '@agentdesk/contracts';

// The provider catalog the mock API serves (`GET /api/providers`): what each installed plugin says about itself. None
// sends a logo, so the web app draws the monogram; the stories of ProviderMark cover the path-data case.

const github: ProviderDto = {
  id: 'github',
  displayName: 'GitHub',
  logo: null,
  changeRequestLabel: 'Pull request',
  capabilities: { code: true, board: true, identity: false, directory: true },
  connect: [
    {
      kind: 'redirect',
      id: 'app',
      label: 'Install the GitHub App',
      description: 'Agent Desk acts as an app on the repositories you choose. Best for teams.',
      actsAsPerson: false,
    },
    {
      kind: 'form',
      id: 'pat',
      label: 'Use a personal access token',
      description: 'Agent Desk acts as you. Comments and pull requests show your login.',
      fields: [{ key: 'token', label: 'Personal access token', type: 'secret' }],
      actsAsPerson: false,
    },
  ],
  intake: ['webhook', 'polling'],
  webhookTip: null,
  docsUrl: null,
};

const gitlab: ProviderDto = {
  id: 'gitlab',
  displayName: 'GitLab',
  logo: null,
  changeRequestLabel: 'Merge request',
  capabilities: { code: true, board: true, identity: false, directory: true },
  connect: [
    {
      kind: 'form',
      id: 'pat',
      label: 'Use a personal access token',
      description: 'Agent Desk acts as you. Comments and merge requests show your login.',
      fields: [
        { key: 'baseUrl', label: 'GitLab URL', type: 'url', example: 'https://gitlab.com' },
        { key: 'token', label: 'Personal access token', type: 'secret' },
      ],
      actsAsPerson: false,
    },
  ],
  intake: ['webhook', 'polling'],
  webhookTip: null,
  docsUrl: null,
};

const jira: ProviderDto = {
  id: 'jira',
  displayName: 'Jira',
  logo: null,
  changeRequestLabel: 'Change request',
  capabilities: { code: false, board: true, identity: false, directory: true },
  connect: [
    {
      kind: 'form',
      id: 'api-token',
      label: 'API token',
      description: 'Agent Desk acts as the account that owns the token.',
      fields: [
        { key: 'siteUrl', label: 'Site URL', type: 'url', example: 'https://your-team.atlassian.net' },
        { key: 'email', label: 'Email', type: 'text', example: 'you@example.com' },
        { key: 'token', label: 'API token', type: 'secret' },
      ],
      actsAsPerson: false,
    },
  ],
  intake: ['polling'],
  webhookTip: null,
  docsUrl: null,
};

const trello: ProviderDto = {
  id: 'trello',
  displayName: 'Trello',
  logo: null,
  changeRequestLabel: 'Change request',
  capabilities: { code: false, board: true, identity: false, directory: true },
  connect: [
    {
      kind: 'form',
      id: 'api-key',
      label: 'API key and token',
      description: 'Agent Desk acts as the account that owns the token.',
      fields: [
        { key: 'key', label: 'API key', type: 'text' },
        { key: 'token', label: 'Token', type: 'secret' },
      ],
      actsAsPerson: false,
    },
  ],
  intake: ['webhook', 'polling'],
  webhookTip: null,
  docsUrl: null,
};

const fake: ProviderDto = {
  id: 'fake',
  displayName: 'Fake',
  logo: null,
  changeRequestLabel: 'Pull request',
  capabilities: { code: true, board: true, identity: false, directory: true },
  connect: [
    {
      kind: 'redirect',
      id: 'install',
      label: 'Use the fake provider',
      description: 'For local runs and tests. Nothing leaves this machine.',
      actsAsPerson: false,
    },
  ],
  intake: ['webhook', 'polling'],
  webhookTip: null,
  docsUrl: null,
};

const fakeBoard: ProviderDto = {
  id: 'fake-board',
  displayName: 'Fake Board',
  logo: null,
  changeRequestLabel: 'Change request',
  capabilities: { code: false, board: true, identity: false, directory: true },
  connect: [
    {
      kind: 'form',
      id: 'token',
      label: 'Token',
      description: 'For local runs and tests. Any token works.',
      fields: [{ key: 'token', label: 'Token', type: 'secret' }],
      actsAsPerson: false,
    },
  ],
  intake: ['polling'],
  webhookTip: null,
  docsUrl: null,
};

/** Every provider the mock deployment has installed, in the order the Connections page lists them. */
export const providerFixtures: ProviderDto[] = [github, gitlab, jira, trello, fake, fakeBoard];
