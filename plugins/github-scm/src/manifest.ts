import type { ProviderManifest } from '@agentdesk/plugin-sdk';

/** Fills in GitHub's new App form: the Setup URL (GitHub does not send the person back without it), the permissions and no webhook. */
const NEW_APP_QUERY =
  'url={origin}&setup_url={returnAddress}&public=false&webhook_active=false&contents=write&issues=write&pull_requests=write';

export const githubManifest: ProviderManifest = {
  id: 'github',
  contractVersion: '2.14.0',
  displayName: 'GitHub',
  // simple-icons 13.21.0 "github" (https://cdn.jsdelivr.net/npm/simple-icons@13.21.0/icons/github.svg), CC0.
  logo: {
    viewBox: '0 0 24 24',
    paths: [
      'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12',
    ],
  },
  changeRequestLabel: 'Pull request',
  connect: [
    {
      id: 'app',
      label: 'GitHub App',
      description:
        'Create a GitHub App for this project, then enter its App ID, URL slug, and downloaded private key. Agent Desk uses the App installation to access only repositories where you install the App. After you continue, GitHub will open the installation page. Select the account and repositories the App should access, then authorize the installation.',
      note: 'The App must be installed on the GitHub account that owns the repositories you want to use. Grant the App these repository permissions: Contents (Read and write), Issues (Read and write), and Pull requests (Read and write). Subscribe to the Issue comment webhook event if you want webhook-based updates.',
      kind: 'redirect',
      actsAsPerson: false,
      registration: {
        create: {
          label: 'Create GitHub App',
          help: 'Opens GitHub with the Setup URL and the permissions filled in. Give the App a name there, select "Create GitHub App", then come back and fill in the fields below.',
          url: `https://github.com/settings/apps/new?${NEW_APP_QUERY}`,
        },
        owner: {
          label: 'GitHub organization',
          help: 'The organization that owns the repositories. Leave this empty if they are on your own account.',
          url: `https://github.com/organizations/{owner}/settings/apps/new?${NEW_APP_QUERY}`,
        },
        returnAddress: {
          label: 'Setup URL',
          help: 'Already have an App? Enter this address as the Setup URL in its settings on GitHub. Without it, GitHub does not bring you back here after the installation, and the connection is not made.',
        },
      },
      setup: [
        {
          key: 'appId',
          label: 'App ID',
          type: 'text',
          help: 'The numeric ID of your GitHub App. Open your app\'s settings and copy the value shown next to "App ID". This is different from the Client ID. For an App of an organization, open the organization\'s settings, then Developer settings, then GitHub Apps.',
          link: { label: 'Open GitHub App settings', url: 'https://github.com/settings/apps' },
          pattern: '^[0-9]+$',
          messages: { required: 'Enter the numeric App ID.', invalid: 'Enter the numeric App ID.' },
        },
        {
          key: 'slug',
          label: 'App slug',
          type: 'text',
          help: "The URL name of your GitHub App, not its display name or numeric App ID. You can find it in the app's installation URL: https://github.com/apps/<your-app-slug>. Use only the slug portion after /apps/.",
          link: { label: 'Find your app slug', url: 'https://github.com/settings/apps' },
          messages: { required: 'Enter the App slug.', mismatch: 'This slug does not match the App ID.' },
        },
        {
          key: 'privateKey',
          label: 'Private key',
          type: 'secret-file',
          help: 'In your App\'s settings on GitHub, open "Credentials" and select "New key" under "Key pairs". GitHub downloads a .pem file to your computer. Upload that downloaded file here. Do not upload the Client secret or paste the App ID.',
          link: {
            label: 'How to generate a private key',
            url: 'https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps',
          },
          accept: '.pem',
          maxBytes: 16384,
          pattern: '-----BEGIN (RSA )?PRIVATE KEY-----[\\s\\S]+-----END (RSA )?PRIVATE KEY-----',
          messages: {
            required: 'Choose the private key file (.pem) for this App.',
            invalid: 'This file is not a PEM private key. Choose the .pem file GitHub gave you.',
          },
        },
        {
          key: 'clientId',
          label: 'Client ID',
          type: 'text',
          optional: true,
          help: 'Find the Client ID in your GitHub App\'s "General" settings. It is different from the numeric App ID. Leave this field empty unless the App has "Request user authorization (OAuth) during installation" turned on, with the Setup URL above as its Callback URL: with a Client ID, the connection fails without them. If you provide a Client ID, you must also provide the matching Client secret.',
          link: { label: 'Open GitHub App settings', url: 'https://github.com/settings/apps' },
        },
        {
          key: 'clientSecret',
          label: 'Client secret',
          type: 'secret',
          optional: true,
          help: 'In the same "General" settings page, select "Generate a new client secret" and copy the value. This is the OAuth client secret, not the App\'s private key. Leave this field empty if you leave Client ID empty. If you provide it, you must also provide the matching Client ID.',
          link: { label: 'Open GitHub App settings', url: 'https://github.com/settings/apps' },
        },
      ],
    },
    {
      id: 'token',
      label: 'Personal access token',
      description: 'Agent Desk acts as you. Comments and pull requests show your login.',
      kind: 'form',
      fields: [
        {
          key: 'token',
          label: 'Personal access token',
          type: 'secret',
          help: 'Paste a GitHub Personal Access Token. Agent Desk will act as your GitHub account, so comments and pull requests will use your identity. We recommend a fine-grained token with access limited to the repositories you want to connect. For a fine-grained token, choose the repository owner and repository access, then grant these repository permissions: Contents: Read and write; Issues: Read and write; Pull requests: Read and write; Metadata: Read (granted automatically by GitHub). If you use a classic token instead, select the repo scope. Your token can only access repositories and perform actions that your GitHub account is already allowed to access. Organization policies may require approval before a token can access organization repositories. Fine-grained tokens have GitHub limitations for outside collaborators, cross-organization access, and some API endpoints: if the token cannot access the selected repositories, use a GitHub App connection instead. Copy the token when GitHub displays it. You cannot view the token value again after leaving the page. Keep it secret like a password.',
          link: { label: 'Create a fine-grained token', url: 'https://github.com/settings/personal-access-tokens/new' },
          moreLinks: [{ label: 'Classic token settings', url: 'https://github.com/settings/tokens' }],
        },
      ],
      actsAsPerson: false,
      personCredential: true,
    },
  ],
  intake: ['webhook', 'polling'],
  offers: { code: true, board: true, directory: true },
  secretShapes: ['gh[pousr]_[A-Za-z0-9]{36,}', 'github_pat_[A-Za-z0-9_]{22,}'],
  webhookTip:
    "Webhooks need admin rights on the repository. For the project's App, set its webhook up from Configure webhook on the connection.",
  webhookSetup: {
    values: [
      { label: 'Content type', value: 'application/json' },
      { label: 'Events to subscribe to', value: 'Issue comments' },
    ],
    usesSecret: true,
  },
  docsUrl: 'https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/connect-github-app-local.md',
};
