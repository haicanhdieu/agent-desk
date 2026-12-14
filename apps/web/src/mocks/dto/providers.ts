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

/** GitLab makes the webhook secret itself and the person pastes it: the manifest's words for that field. */
export const gitlabIssuedSecret = {
  label: 'Signing token',
  help: 'The token you generated in GitLab. It starts with whsec_.',
  pattern: '^whsec_[A-Za-z0-9+/]+={0,2}$',
  invalid: 'This is not a GitLab signing token. Paste the token GitLab generated; it starts with whsec_.',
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
      id: 'bot',
      label: 'Bot account',
      description:
        "Agent Desk acts as a bot. Comments and merge requests show the bot's name. Use a service account token, or a project or group access token.",
      fields: [
        {
          key: 'token',
          label: 'Access token',
          type: 'secret',
          help: 'Needs the api and write_repository scopes. Give a project or group token the Developer role.',
          messages: {
            invalid:
              'Paste a service account, project or group access token with the api and write_repository scopes that has not expired.',
          },
        },
      ],
      actsAsPerson: false,
    },
    {
      kind: 'form',
      id: 'pat',
      label: 'Personal access token',
      description: 'Agent Desk acts as you. Comments and merge requests show your login.',
      fields: [
        {
          key: 'token',
          label: 'Personal access token',
          type: 'secret',
          help: 'Needs the api and write_repository scopes.',
          messages: {
            invalid:
              'Paste your own personal access token with the api and write_repository scopes that has not expired.',
          },
        },
      ],
      actsAsPerson: false,
    },
  ],
  intake: ['webhook', 'polling'],
  webhookTip:
    'Webhooks need the Maintainer or Owner role on the GitLab project, and GitLab must be able to reach this Agent Desk address.',
  webhookSetup: {
    values: [],
    steps: [
      "In GitLab 19.1 or later, open your project's Settings > Webhooks, add a webhook and paste the Webhook URL into URL. On an older GitLab, use Polling.",
      'Select Generate signing token and copy the token. GitLab shows it only once.',
      'Under Trigger, tick Comments and Confidential comments.',
      'Under SSL verification, tick Enable SSL verification.',
      'Save the webhook in GitLab, then paste the signing token below and select Save.',
      'Warning: with Confidential comments ticked, a command in an internal note gets a reply that everyone who can see the issue or merge request can read.',
    ],
    usesSecret: true,
    issuedSecret: gitlabIssuedSecret,
  },
  docsUrl: 'https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/connect-gitlab.md',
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
        {
          key: 'site',
          label: 'Jira site',
          type: 'url',
          example: 'https://your-team.atlassian.net',
          help: 'The address you open Jira at, like https://your-team.atlassian.net. No path.',
          messages: {
            required: 'Enter your Jira site address.',
            invalid: 'Enter your Atlassian Cloud address, like https://your-team.atlassian.net, with no path or port.',
          },
        },
        {
          key: 'email',
          label: 'Account email',
          type: 'text',
          example: 'you@example.com',
          help: 'The email of the Atlassian account that owns the token.',
          messages: { required: 'Enter the account email.' },
        },
        {
          key: 'apiToken',
          label: 'API token',
          type: 'secret',
          help: 'Create it in your Atlassian account. A scoped token works too: it needs read:jira-work, read:jira-user and write:jira-work (read issues and people, add comments).',
          link: {
            label: 'Create an API token',
            url: 'https://id.atlassian.com/manage-profile/security/api-tokens',
          },
          messages: {
            required: 'Enter the API token.',
            invalid: 'Jira refused the email or token. Check both; Jira does not say which one is wrong.',
          },
        },
      ],
      actsAsPerson: false,
      messages: {
        refused: {
          title: 'Jira would not let this account in',
          body: 'The account lacks permission or is locked. Sign in to Jira once in a browser, then try again.',
        },
      },
    },
  ],
  intake: ['webhook', 'polling'],
  webhookTip:
    'Creating a webhook in Jira needs the Administer Jira permission. Agent Desk cannot create it for you: you set it up by hand with Configure webhook.',
  webhookSetup: {
    values: [
      { label: 'Events', value: 'Comment created' },
      { label: 'JQL filter (optional)', value: 'project = <KEY>' },
    ],
    steps: [
      "In Jira, open Settings > System > WebHooks (or your project's automation) and create a webhook.",
      'Paste the Webhook URL above into URL, and under Events tick only Comment created.',
      'Optionally narrow it with the JQL filter above, using your project key.',
      'Paste the secret below into Secret, save the webhook in Jira, then select Save here.',
    ],
    usesSecret: true,
  },
  docsUrl: 'https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/connect-jira.md',
};

/**
 * Trello as the unmanaged flow (a key, a token, and a webhook the person creates by hand). The real manifest is managed
 * (key, secret, token; the desk creates the webhook): that one is `trelloManaged` below, which the managed-webhook
 * scenarios use. This one stays so the manual flow keeps a fixture.
 */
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

/**
 * The origin the provider list supplies for a provider that asks the person to allow one (public origin, no path).
 * The texts below are data: a Trello-like provider repeats the Trello plugin manifest copy so the screens can be
 * proven against it; no component reads a provider name.
 */
export const MOCK_PUBLIC_ORIGIN = 'https://desk.example.test';

/** A Trello-like provider whose webhook the desk creates itself, with every help text of the Trello manifest. */
export const trelloManaged: ProviderDto = {
  id: 'trello-managed',
  displayName: 'Trello',
  logo: null,
  changeRequestLabel: 'Change request',
  capabilities: { code: false, board: true, directory: true },
  connect: [
    {
      kind: 'form',
      id: 'api-key',
      label: 'API key, secret and token',
      description: 'Agent Desk acts as the account that owns the token.',
      fields: [
        {
          key: 'key',
          label: 'API key',
          type: 'text',
          help: 'In your Trello app, open Trello Auth and copy the API key.',
          link: { label: "Open Trello's app page", url: 'https://trello.com/apps/admin' },
          messages: { invalid: 'Trello refused this API key.' },
        },
        {
          key: 'secret',
          label: 'API secret',
          type: 'secret',
          help: "The Secret on the same page. Agent Desk uses it to check Trello's deliveries.",
        },
        {
          key: 'token',
          label: 'API token',
          type: 'secret',
          help: 'Not the Secret. Create it for the API key above, select Allow, and paste it here.',
          link: {
            label: 'Create token on Trello',
            url: 'https://trello.com/1/authorize?key={key}&name=Agent%20Desk&scope=read,write&expiration=never&response_type=token',
          },
          messages: {
            invalid: 'Trello refused this token. Create it with Create token on Trello; the Secret is not the token.',
          },
        },
      ],
      actsAsPerson: false,
      origin: {
        label: 'Allowed origin',
        value: MOCK_PUBLIC_ORIGIN,
        help: "Trello asks for it when you create the app. Add it to the app's allowed origins.",
      },
      messages: {
        refused: { title: 'Trello refused the key or token', body: 'Check both values. The Secret is not the token.' },
      },
    },
  ],
  intake: ['webhook', 'polling'],
  webhookTip: 'Webhooks need a public address Trello can reach. Create one with Configure webhook on Connections.',
  webhookSetup: {
    values: [],
    steps: [],
    usesSecret: false,
    managed: {
      listensFor: 'card comments',
      messages: {
        reauth: "Trello refused the connection's credentials. Reconnect this connection.",
        webhook_unreachable: 'Trello could not reach Agent Desk. It needs a public address.',
      },
    },
  },
  docsUrl: null,
};

/** A generic managed provider with no provider-specific text: the dialog must work from the data alone. */
export const exampleBoard: ProviderDto = {
  id: 'example-board',
  displayName: 'Example Board Provider',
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
        { key: 'key', label: 'API key', type: 'text', help: 'Copy the API key from the provider.' },
        { key: 'token', label: 'API token', type: 'secret', help: 'Create a token for that key.' },
      ],
      actsAsPerson: false,
      origin: { label: 'Allowed origin', value: MOCK_PUBLIC_ORIGIN, help: 'Allow this origin at the provider.' },
      messages: { refused: { title: 'The provider refused the key or token', body: 'Check both values.' } },
    },
  ],
  intake: ['webhook', 'polling'],
  webhookTip: null,
  webhookSetup: { values: [], steps: [], usesSecret: false, managed: { listensFor: 'card changes' } },
  docsUrl: null,
};

/** A made-up provider whose manifest declares no help, no origin, no refusal text and no managed webhook (manual). */
export const acmeBoard: ProviderDto = {
  id: 'acme-board',
  displayName: 'Acme Board',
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
        { key: 'token', label: 'API token', type: 'secret' },
      ],
      actsAsPerson: false,
    },
  ],
  intake: ['webhook', 'polling'],
  webhookTip: null,
  webhookSetup: { values: [{ label: 'Events to subscribe to', value: 'Card comments' }], steps: [], usesSecret: true },
  docsUrl: null,
};

/**
 * Providers only a managed-webhook scenario adds to the catalog (`providerFixtures` stays as it was, so every other
 * spec sees the same provider list).
 */
export const managedProviderFixtures: ProviderDto[] = [trelloManaged, exampleBoard, acmeBoard];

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
