import { readFileSync } from 'node:fs';
import type { ProviderManifest } from '@agentdesk/plugin-sdk';

const guide = (file: string): string => readFileSync(new URL(`../docs/user-guides/${file}`, import.meta.url), 'utf8');

export const gitlabManifest: ProviderManifest = {
  id: 'gitlab',
  contractVersion: '2.21.0',
  displayName: 'GitLab',
  // simple-icons 13.21.0 "gitlab" (https://cdn.jsdelivr.net/npm/simple-icons@13.21.0/icons/gitlab.svg), CC0.
  logo: {
    viewBox: '0 0 24 24',
    paths: [
      'm23.6004 9.5927-.0337-.0862L20.3.9814a.851.851 0 0 0-.3362-.405.8748.8748 0 0 0-.9997.0539.8748.8748 0 0 0-.29.4399l-2.2055 6.748H7.5375l-2.2057-6.748a.8573.8573 0 0 0-.29-.4412.8748.8748 0 0 0-.9997-.0537.8585.8585 0 0 0-.3362.4049L.4332 9.5015l-.0325.0862a6.0657 6.0657 0 0 0 2.0119 7.0105l.0113.0087.03.0213 4.976 3.7264 2.462 1.8633 1.4995 1.1321a1.0085 1.0085 0 0 0 1.2197 0l1.4995-1.1321 2.4619-1.8633 5.006-3.7489.0125-.01a6.0682 6.0682 0 0 0 2.0094-7.003z',
    ],
  },
  changeRequestLabel: 'Merge request',
  connect: [
    {
      id: 'bot',
      label: 'Bot account',
      guide: guide('connect-gitlab-bot.md'),
      description:
        'Agent Desk acts as a bot instead of your personal GitLab account. Comments and merge requests are attributed to the bot identity. You can use a GitLab service account personal access token, a project access token, or a group access token. Choose the token type based on the repositories the bot needs to access.',
      kind: 'form',
      fields: [
        {
          key: 'token',
          label: 'Access token',
          type: 'secret',
          help: "Paste an active GitLab access token with both the api and write_repository scopes. Choose one of these token types: Service account personal access token: access is based on the service account's project and group memberships. Open the service account and create a personal access token for it. Project access token: access is limited to the project where it was created. You need the Maintainer or Owner role to create it. Set the token role to Developer and select the api and write_repository scopes. Group access token: access covers the group and its projects. You need the Owner role to create it. Set the token role to Developer and select the api and write_repository scopes. On GitLab.com, group access tokens require a Premium or Ultimate subscription and are unavailable during a trial. The api scope provides read/write API access. The write_repository scope provides Git-over-HTTPS read/write access. The token must be active and not expired. Copy the token immediately after creating it. GitLab shows the token value only once; you cannot view it again later. A group access token connects, but runs cannot use it.",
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
          messages: {
            invalid:
              'Paste a service account, project or group access token with the api and write_repository scopes that has not expired.',
          },
        },
      ],
      actsAsPerson: false,
    },
    {
      id: 'pat',
      label: 'Personal access token',
      guide: guide('connect-gitlab-token.md'),
      description: 'Agent Desk acts as you. Comments and merge requests show your login.',
      kind: 'form',
      fields: [
        {
          key: 'token',
          label: 'Personal access token',
          type: 'secret',
          help: 'Paste your own GitLab personal access token. Agent Desk will act as your GitLab user, so comments and merge requests will be attributed to you. To create one, open your avatar menu, select Edit profile, then go to Access > Personal access tokens. Select "Legacy token", enter a token name and expiration date, and select both api and write_repository scopes before generating the token. The api scope grants read/write access to the GitLab API. The write_repository scope grants read/write access to repositories over Git HTTPS. The token must be active, not revoked, and not expired. On GitLab Self-Managed, open the equivalent token settings page on your own GitLab host, not gitlab.com. Copy the token immediately after generating it. GitLab displays the token value only once, so you cannot retrieve it later.',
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
          messages: {
            invalid:
              'Paste your own personal access token with the api and write_repository scopes that has not expired.',
          },
        },
      ],
      actsAsPerson: false,
      personCredential: true,
    },
  ],
  intake: ['webhook', 'polling'],
  offers: { code: true, board: true, directory: true },
  secretShapes: ['glpat-[A-Za-z0-9_-]{20,}', 'gloas-[A-Za-z0-9_-]{20,}', 'glrt-[A-Za-z0-9_-]{20,}'],
  webhookSetup: {
    values: [],
    usesSecret: true,
    issuedSecret: {
      label: 'Signing token',
      help: 'The token you generated in GitLab. It starts with whsec_.',
      pattern: '^whsec_[A-Za-z0-9+/]+={0,2}$',
      invalid: 'This is not a GitLab signing token. Paste the token GitLab generated; it starts with whsec_.',
    },
    steps: [
      "In GitLab 19.1 or later, open your project's Settings > Webhooks, add a webhook and paste the Webhook URL into URL. On an older GitLab, use Polling.",
      'Select Generate signing token and copy the token. GitLab shows it only once.',
      'Under Trigger, tick Comments and Confidential comments.',
      'Under SSL verification, tick Enable SSL verification.',
      'Save the webhook in GitLab, then paste the signing token below and select Save.',
      'Warning: with Confidential comments ticked, a command in an internal note gets a reply that everyone who can see the issue or merge request can read.',
    ],
  },
  webhookTip:
    'Webhooks need the Maintainer or Owner role on the GitLab project, and GitLab must be able to reach this Agent Desk address.',
  docsUrl: 'https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/connect-gitlab.md',
};
