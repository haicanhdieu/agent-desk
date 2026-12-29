import type { ProviderDto } from '@agentdesk/contracts';

// The provider catalog the mock API serves (`GET /api/providers`): what each installed plugin says about itself. None
// GitHub, GitLab, Jira and Trello send logo path data (the plugin manifests carry it): one path each, from simple-icons
// 13.21.0 (CC0 data), https://cdn.jsdelivr.net/npm/simple-icons@13.21.0/icons/<name>.svg. The fake plugins send none,
// so the web app draws the monogram for them.

/**
 * The origin the provider list supplies for a provider that asks the person to allow one (public origin, no path).
 * The texts below are data: a Trello-like provider repeats the Trello plugin manifest copy so the screens can be
 * proven against it; no component reads a provider name.
 */
export const MOCK_PUBLIC_ORIGIN = 'https://desk.example.test';

/** A short sample guide, distinct per subject. The real text ships with each plugin. */
const sampleGuide = (subject: string): string => `## ${subject} sample guide\n\nSample steps for ${subject}.\n`;

const githubAppGuide = `## GitHub App sample guide

- Create a GitHub App.
- Install it on your account.

| Setting | Value |
| ------- | ----- |
| Callback URL | \`${MOCK_PUBLIC_ORIGIN}/api/connections/github/callback\` |

\`\`\`text
Contents: Read and write
\`\`\`

Read [Registering a GitHub App](https://docs.github.com/en/apps/creating-github-apps).
`;

const github: ProviderDto = {
  id: 'github',
  displayName: 'GitHub',
  logo: {
    viewBox: '0 0 24 24',
    paths: [
      'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12',
    ],
  },
  changeRequestLabel: 'Pull request',
  capabilities: { code: true, board: true, directory: true },
  connect: [
    {
      kind: 'redirect',
      id: 'app',
      guide: githubAppGuide,
      callback: {
        label: 'Callback URL',
        value: `${MOCK_PUBLIC_ORIGIN}/api/connections/github/callback`,
        help: 'Add it as a Callback URL in your GitHub App if you fill in Client ID and Client secret.',
      },
      label: 'GitHub App',
      description: 'This project uses its own GitHub App. You enter its App ID, slug and private key, then install it.',
      note: 'The App must be installed on the GitHub account that owns the repositories you want to use. Grant the App these repository permissions: Contents (Read and write), Issues (Read and write), and Pull requests (Read and write), and this organization permission: Members: read. For webhooks, connect first, then use Configure webhook and subscribe to Issue comments.',
      actsAsPerson: false,
      setup: [
        {
          key: 'appId',
          label: 'App ID',
          type: 'text',
          help: 'The numeric ID of your GitHub App.',
          link: { label: 'Open GitHub App settings', url: 'https://github.com/settings/apps' },
          moreLinks: [{ label: 'GitHub App quickstart', url: 'https://docs.github.com/en/apps/quickstart' }],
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
          help: 'Upload the .pem file GitHub downloaded.',
          link: { label: 'How to generate a private key', url: 'https://docs.github.com/en/apps/keys' },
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
      guide: sampleGuide('GitHub personal access token'),
      label: 'Personal access token',
      description: 'Agent Desk acts as you. Comments and pull requests show your login.',
      fields: [
        {
          key: 'token',
          label: 'Personal access token',
          type: 'secret',
          help: 'Paste a GitHub personal access token.',
          link: { label: 'Create a fine-grained token', url: 'https://github.com/settings/personal-access-tokens/new' },
          moreLinks: [{ label: 'Classic token settings', url: 'https://github.com/settings/tokens' }],
        },
      ],
      actsAsPerson: false,
      personCredential: true,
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
  logo: {
    viewBox: '0 0 24 24',
    paths: [
      'm23.6004 9.5927-.0337-.0862L20.3.9814a.851.851 0 0 0-.3362-.405.8748.8748 0 0 0-.9997.0539.8748.8748 0 0 0-.29.4399l-2.2055 6.748H7.5375l-2.2057-6.748a.8573.8573 0 0 0-.29-.4412.8748.8748 0 0 0-.9997-.0537.8585.8585 0 0 0-.3362.4049L.4332 9.5015l-.0325.0862a6.0657 6.0657 0 0 0 2.0119 7.0105l.0113.0087.03.0213 4.976 3.7264 2.462 1.8633 1.4995 1.1321a1.0085 1.0085 0 0 0 1.2197 0l1.4995-1.1321 2.4619-1.8633 5.006-3.7489.0125-.01a6.0682 6.0682 0 0 0 2.0094-7.003z',
    ],
  },
  changeRequestLabel: 'Merge request',
  capabilities: { code: true, board: true, directory: true },
  connect: [
    {
      kind: 'form',
      id: 'bot',
      guide: sampleGuide('GitLab bot account'),
      label: 'Bot account',
      description:
        "Agent Desk acts as a bot. Comments and merge requests show the bot's name. Use a service account token, or a project or group access token.",
      fields: [
        {
          key: 'token',
          label: 'Access token',
          type: 'secret',
          help: 'Needs the api and write_repository scopes. Give a project or group token the Developer role. A group access token connects, but runs cannot use it.',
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
      guide: sampleGuide('GitLab personal access token'),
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
  logo: {
    viewBox: '0 0 24 24',
    paths: [
      'M11.571 11.513H0a5.218 5.218 0 0 0 5.232 5.215h2.13v2.057A5.215 5.215 0 0 0 12.575 24V12.518a1.005 1.005 0 0 0-1.005-1.005zm5.723-5.756H5.736a5.215 5.215 0 0 0 5.215 5.214h2.129v2.058a5.218 5.218 0 0 0 5.215 5.214V6.758a1.001 1.001 0 0 0-1.001-1.001zM23.013 0H11.455a5.215 5.215 0 0 0 5.215 5.215h2.129v2.057A5.215 5.215 0 0 0 24 12.483V1.005A1.001 1.001 0 0 0 23.013 0Z',
    ],
  },
  changeRequestLabel: 'Change request',
  capabilities: { code: false, board: true, directory: true },
  connect: [
    {
      kind: 'form',
      id: 'api-token',
      guide: sampleGuide('Jira API token'),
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
  logo: {
    viewBox: '0 0 24 24',
    paths: [
      'M21.147 0H2.853A2.86 2.86 0 000 2.853v18.294A2.86 2.86 0 002.853 24h18.294A2.86 2.86 0 0024 21.147V2.853A2.86 2.86 0 0021.147 0zM10.34 17.287a.953.953 0 01-.953.953h-4a.954.954 0 01-.954-.953V5.38a.953.953 0 01.954-.953h4a.954.954 0 01.953.953zm9.233-5.467a.944.944 0 01-.953.947h-4a.947.947 0 01-.953-.947V5.38a.953.953 0 01.953-.953h4a.954.954 0 01.953.953z',
    ],
  },
  changeRequestLabel: 'Change request',
  capabilities: { code: false, board: true, directory: true },
  connect: [
    {
      kind: 'form',
      id: 'api-key',
      guide: sampleGuide('Trello API key and token'),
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
      guide: sampleGuide('Fake provider'),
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
      guide: sampleGuide('Fake Board token'),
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
      guide: sampleGuide('Trello API key, secret and token'),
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
      guide: sampleGuide('Example Board API key'),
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
      guide: sampleGuide('Acme Board API key'),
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

/** GitLab whose token fields carry the manifest's links (#625); the shared `gitlab` fixture keeps its plain help. */
export const gitlabWithLinks: ProviderDto = {
  ...gitlab,
  connect: gitlab.connect.map((m) => {
    if (m.kind !== 'form') return m;
    return {
      ...m,
      fields: m.fields.map((f) =>
        m.id === 'bot'
          ? {
              ...f,
              link: {
                label: 'Create a project access token',
                url: 'https://docs.gitlab.com/user/project/settings/project_access_tokens/',
              },
              moreLinks: [
                {
                  label: 'Create a group access token',
                  url: 'https://docs.gitlab.com/user/group/settings/group_access_tokens/',
                },
                { label: 'Create a service account', url: 'https://docs.gitlab.com/user/profile/service_accounts/' },
                {
                  label: 'Create a personal access token',
                  url: 'https://docs.gitlab.com/user/profile/personal_access_tokens/',
                },
              ],
            }
          : {
              ...f,
              link: {
                label: 'Create a personal access token',
                url: 'https://gitlab.com/-/user_settings/personal_access_tokens',
              },
              moreLinks: [
                {
                  label: 'Personal access token documentation',
                  url: 'https://docs.gitlab.com/user/profile/personal_access_tokens/',
                },
              ],
            },
      ),
    };
  }),
};
