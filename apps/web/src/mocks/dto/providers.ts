import type { ProviderDto } from '@agentdesk/contracts';

// The provider catalog the mock API serves (`GET /api/providers`): what each installed plugin says about itself. None
// sends a logo, so the web app draws the monogram; the stories of ProviderMark cover the path-data case.

const github: ProviderDto = {
  id: 'github',
  displayName: 'GitHub',
  logo: null,
  changeRequestLabel: 'Pull request',
  capabilities: { code: true, board: true, directory: true },
  connect: [
    {
      kind: 'redirect',
      id: 'app',
      label: 'GitHub App',
      description: 'This project uses its own GitHub App. You enter its App ID, slug and private key, then install it.',
      actsAsPerson: false,
      setup: [
        {
          key: 'appId',
          label: 'App ID',
          type: 'text',
          pattern: '^[0-9]+$',
          messages: { required: 'Enter the numeric App ID.', invalid: 'Enter the numeric App ID.' },
        },
        {
          key: 'slug',
          label: 'App slug',
          type: 'text',
          messages: { required: 'Enter the App slug.', mismatch: 'This slug does not match the App ID.' },
        },
        {
          key: 'privateKey',
          label: 'Private key',
          type: 'secret-file',
          accept: '.pem',
          maxBytes: 16384,
          pattern: '-----BEGIN (RSA )?PRIVATE KEY-----[\\s\\S]+-----END (RSA )?PRIVATE KEY-----',
          messages: {
            required: 'Choose the private key file (.pem) for this App.',
            invalid: 'This file is not a PEM private key. Choose the .pem file GitHub gave you.',
          },
        },
        { key: 'clientId', label: 'Client ID', type: 'text', optional: true },
        { key: 'clientSecret', label: 'Client secret', type: 'secret', optional: true },
      ],
    },
    {
      kind: 'form',
      id: 'pat',
      label: 'Personal access token',
      description: 'Agent Desk acts as you. Comments and pull requests show your login.',
      fields: [{ key: 'token', label: 'Personal access token', type: 'secret' }],
      actsAsPerson: false,
    },
  ],
  intake: ['webhook', 'polling'],
  webhookTip: null,
  webhookSetup: {
    values: [
      { label: 'Content type', value: 'application/json' },
      { label: 'Events to subscribe to', value: 'Issue comments' },
    ],
    steps: [],
    usesSecret: true,
  },
  docsUrl: null,
};

const gitlab: ProviderDto = {
  id: 'gitlab',
  displayName: 'GitLab',
  logo: null,
  changeRequestLabel: 'Merge request',
  capabilities: { code: true, board: true, directory: true },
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
  webhookSetup: { values: [{ label: 'Events to subscribe to', value: 'Comments' }], steps: [], usesSecret: true },
  docsUrl: null,
};

const jira: ProviderDto = {
  id: 'jira',
  displayName: 'Jira',
  logo: null,
  changeRequestLabel: 'Change request',
  capabilities: { code: false, board: true, directory: true },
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
  webhookSetup: null,
  docsUrl: null,
};

const trello: ProviderDto = {
  id: 'trello',
  displayName: 'Trello',
  logo: null,
  changeRequestLabel: 'Change request',
  capabilities: { code: false, board: true, directory: true },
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
  docsUrl: null,
};

const fake: ProviderDto = {
  id: 'fake',
  displayName: 'Fake',
  logo: null,
  changeRequestLabel: 'Pull request',
  capabilities: { code: true, board: true, directory: true },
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
  webhookSetup: { values: [{ label: 'Events to subscribe to', value: 'Fake comments' }], steps: [], usesSecret: true },
  docsUrl: null,
};

const fakeBoard: ProviderDto = {
  id: 'fake-board',
  displayName: 'Fake Board',
  logo: null,
  changeRequestLabel: 'Change request',
  capabilities: { code: false, board: true, directory: true },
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
  webhookSetup: null,
  docsUrl: null,
};

/** Every provider the mock deployment has installed, in the order the Connections page lists them. */
export const providerFixtures: ProviderDto[] = [github, gitlab, jira, trello, fake, fakeBoard];

/**
 * Providers by what they offer, for the stories of the connection components: both types, repository only, board
 * only, and a provider whose plugin is gone (no catalog entry).
 */
export const providersByType = {
  both: github,
  repositoryOnly: { ...fake, capabilities: { code: true, board: false, directory: true } } satisfies ProviderDto,
  boardOnly: jira,
  unavailable: null,
} as const;
