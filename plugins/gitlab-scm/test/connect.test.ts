import { readFileSync } from 'node:fs';
import type { CompletedConnection, ConnectionContext, ConnectPart, PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { gitlabProvider } from '../src/index';

const API = 'https://gitlab.com/api/v4';
const REDIRECT = 'https://desk.test/api/connections/gitlab/callback';
const NOW = new Date('2026-11-12T10:00:00Z');
const TOKEN = 'glpat-aaaaaaaaaaaaaaaaaaaa';
const guide = (file: string): string => readFileSync(new URL(`../docs/user-guides/${file}`, import.meta.url), 'utf8');

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')) as Record<string, unknown>;

const ctx: ConnectionContext = {
  connectionId: 'c1',
  externalId: '1',
  config: {},
  credential: { token: TOKEN },
};

interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function connectOf(
  exchanges: RecordedExchange[],
  config: Record<string, unknown> = {},
): { part: ConnectPart; sent: Sent[] } {
  const t = recordedTransport(exchanges);
  const sent: Sent[] = [];
  const deps: PluginDeps = {
    config,
    fetch: (input, init) => {
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      sent.push({
        method: init?.method ?? 'GET',
        url: String(input),
        headers,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return t.fetch(input, init);
    },
    now: () => NOW,
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  return { part: gitlabProvider.create(deps).connect, sent };
}

const at = (base: string, path: string, status: number, body: unknown, headers?: Record<string, string>) =>
  ({ method: 'GET', url: `${base}/api/v4${path}`, status, body, ...(headers ? { headers } : {}) }) as RecordedExchange;

const user: RecordedExchange = at('https://gitlab.com', '/user', 200, fixture('user.json'));
const userOf = (name: string, base = 'https://gitlab.com'): RecordedExchange => at(base, '/user', 200, fixture(name));
const selfOf = (over: Record<string, unknown> = {}, base = 'https://gitlab.com'): RecordedExchange =>
  at(base, '/personal_access_tokens/self', 200, { ...fixture('token.self.json'), ...over });
const projectOf = (over: Record<string, unknown> = {}, base = 'https://gitlab.com'): RecordedExchange =>
  at(base, '/projects/3', 200, { ...fixture('project.json'), ...over });
const groupOf = (over: Record<string, unknown> = {}, base = 'https://gitlab.com'): RecordedExchange =>
  at(base, '/groups/10', 200, { ...fixture('group.json'), ...over });

const connectWith = (part: ConnectPart, methodId: string, token: string = TOKEN): Promise<CompletedConnection> =>
  part.completeConnect({ methodId, fields: { token }, redirectUri: REDIRECT });

const refusal = { code: 'conflict', reason: 'setup_field_invalid', field: 'token' };

describe('webhookSetup', () => {
  it('webhookSetup', async () => {
    const { gitlabManifest } = await import('../src/manifest');
    expect(gitlabManifest.webhookSetup).toEqual({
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
    });
    expect(gitlabManifest.contractVersion).toBe('2.21.0');
  });
});

describe('connect methods', () => {
  it('methods', () => {
    const methods = gitlabProvider.manifest.connect;
    expect(methods).toEqual([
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
    ]);
  });

  it('has no redirect way, no webhook registration and no OAuth', async () => {
    expect(Object.keys(gitlabProvider.config.shape)).toEqual(['GITLAB_BASE_URL']);
    const { part } = connectOf([]);
    for (const methodId of ['bot', 'pat', 'token']) {
      await expect(part.startConnect({ methodId, state: 'S', redirectUri: REDIRECT })).rejects.toMatchObject({
        code: 'not_found',
      });
    }
    await expect(
      part.completeConnect({ methodId: 'token', fields: { token: TOKEN }, redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(part.refreshCredential).toBeUndefined();
    expect(part.registerWebhookTarget).toBeUndefined();
  });

  it('refuses a host that is not https when the plugin is built', () => {
    expect(() => connectOf([], { GITLAB_BASE_URL: 'http://git.example.com' })).toThrowError(
      expect.objectContaining({ code: 'unavailable' }) as Error,
    );
  });
});

const scopesApiWrite = 'api, write_repository';

describe('completeConnect(bot, pat)', () => {
  it('connect: a project access token is named by its project', async () => {
    const { part, sent } = connectOf([userOf('user.project-bot.json'), selfOf(), projectOf()]);
    const done = await connectWith(part, 'bot', ` ${TOKEN} `);
    expect(done).toEqual({
      externalId: 'project:3',
      accountName: 'acme/widgets',
      capabilities: { code: true, board: true },
      config: { userId: '42' },
      credential: { token: TOKEN },
      actingAs: null,
      manageUrl: 'https://gitlab.com/acme/widgets/-/settings/access_tokens',
      displayValues: [
        { label: 'Token', value: 'Project access token' },
        { label: 'Scopes', value: scopesApiWrite },
        { label: 'Expires', value: '12 Dec 2027' },
      ],
    });
    expect(sent.map((s) => s.url.replace(API, ''))).toEqual(['/user', '/personal_access_tokens/self', '/projects/3']);
    expect(sent[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('connect: a group access token is named by its group', async () => {
    const { part } = connectOf([userOf('user.group-bot.json'), selfOf(), groupOf()]);
    expect(await connectWith(part, 'bot')).toEqual({
      externalId: 'group:10',
      accountName: 'acme',
      capabilities: { code: true, board: true },
      config: { userId: '43' },
      credential: { token: TOKEN },
      actingAs: null,
      manageUrl: 'https://gitlab.com/groups/acme/-/settings/access_tokens',
      displayValues: [
        { label: 'Token', value: 'Group access token' },
        { label: 'Scopes', value: scopesApiWrite },
        { label: 'Expires', value: '12 Dec 2027' },
      ],
    });
  });

  it('connect: a service account with no display name is named by its login', async () => {
    for (const name of [undefined, '', '   ']) {
      const account = { ...fixture('user.service-account.json'), name };
      const { part } = connectOf([at('https://gitlab.com', '/user', 200, account), selfOf()]);
      expect((await connectWith(part, 'bot')).accountName).toBe('service_account_0f3a9c1b2d');
    }
  });

  it('connect: a service account token is named by its display name and has no manage link', async () => {
    const { part, sent } = connectOf([userOf('user.service-account.json'), selfOf()]);
    expect(await connectWith(part, 'bot')).toEqual({
      externalId: '77',
      accountName: 'Agent Desk service account',
      capabilities: { code: true, board: true },
      config: {},
      credential: { token: TOKEN },
      actingAs: null,
      manageUrl: null,
      displayValues: [
        { label: 'Token', value: 'Service account token' },
        { label: 'Scopes', value: scopesApiWrite },
        { label: 'Expires', value: '12 Dec 2027' },
      ],
    });
    expect(sent).toHaveLength(2);
  });

  it('connect: a personal access token is named by its login', async () => {
    const { part, sent } = connectOf([user, selfOf()]);
    expect(await connectWith(part, 'pat')).toEqual({
      externalId: '1',
      accountName: 'john_smith',
      capabilities: { code: true, board: true },
      config: {},
      credential: { token: TOKEN },
      actingAs: null,
      manageUrl: 'https://gitlab.com/-/user_settings/personal_access_tokens',
      displayValues: [
        { label: 'Token', value: 'Personal access token' },
        { label: 'Scopes', value: scopesApiWrite },
        { label: 'Expires', value: '12 Dec 2027' },
      ],
    });
    expect(sent).toHaveLength(2);
  });

  it('connect: a token with no expiry shows Never', async () => {
    const { part } = connectOf([user, selfOf({ expires_at: null })]);
    const done = await connectWith(part, 'pat');
    expect(done.displayValues).toContainEqual({ label: 'Expires', value: 'Never' });
  });

  it('connect: a subgroup project and group keep their slashes', async () => {
    const proj = connectOf([
      userOf('user.project-bot.json'),
      selfOf(),
      projectOf({ path_with_namespace: 'acme/web/shop' }),
    ]);
    const p = await connectWith(proj.part, 'bot');
    expect(p.accountName).toBe('acme/web/shop');
    expect(p.manageUrl).toBe('https://gitlab.com/acme/web/shop/-/settings/access_tokens');
    const grp = connectOf([userOf('user.group-bot.json'), selfOf(), groupOf({ full_path: 'acme/web' })]);
    const g = await connectWith(grp.part, 'bot');
    expect(g.accountName).toBe('acme/web');
    expect(g.manageUrl).toBe('https://gitlab.com/groups/acme/web/-/settings/access_tokens');
  });

  it('connect: a personal token through bot, and each bot kind through pat, are refused on the token field', async () => {
    await expect(connectWith(connectOf([user, selfOf()]).part, 'bot')).rejects.toMatchObject(refusal);
    for (const name of ['user.project-bot.json', 'user.group-bot.json', 'user.service-account.json']) {
      await expect(connectWith(connectOf([userOf(name), selfOf()]).part, 'pat')).rejects.toMatchObject(refusal);
    }
  });

  it('connect: a person named like a project bot is a personal token', async () => {
    const lookalike = { ...fixture('user.json'), username: 'project_1_bot', bot: false };
    const { part } = connectOf([at('https://gitlab.com', '/user', 200, lookalike), selfOf()]);
    const done = await connectWith(part, 'pat');
    expect(done.displayValues).toContainEqual({ label: 'Token', value: 'Personal access token' });
    expect(done.externalId).toBe('1');
  });

  it.each([
    ['without api', { scopes: ['write_repository'] }],
    ['inactive', { active: false }],
    ['revoked', { revoked: true }],
    ['expiring today', { expires_at: '2026-11-12' }],
    ['expired', { expires_at: '2026-11-11' }],
  ])('refuses a token %s', async (_name, over) => {
    await expect(connectWith(connectOf([user, selfOf(over)]).part, 'pat')).rejects.toMatchObject(refusal);
  });

  it('refuses a token without write_repository', async () => {
    const { part } = connectOf([user, selfOf({ scopes: ['api'] })]);
    await expect(connectWith(part, 'pat')).rejects.toMatchObject(refusal);
  });

  it('refuses an unknown token on 401 and 403 at every step, and an empty token', async () => {
    for (const status of [401, 403]) {
      const body = { message: 'no' };
      const cases: [string, RecordedExchange[]][] = [
        ['pat', [at('https://gitlab.com', '/user', status, body)]],
        ['pat', [user, at('https://gitlab.com', '/personal_access_tokens/self', status, body)]],
        ['bot', [userOf('user.project-bot.json'), selfOf(), at('https://gitlab.com', '/projects/3', status, body)]],
        ['bot', [userOf('user.group-bot.json'), selfOf(), at('https://gitlab.com', '/groups/10', status, body)]],
      ];
      for (const [methodId, exchanges] of cases) {
        await expect(connectWith(connectOf(exchanges).part, methodId)).rejects.toMatchObject(refusal);
      }
    }
    const { part, sent } = connectOf([]);
    await expect(connectWith(part, 'bot', '  ')).rejects.toMatchObject(refusal);
    await expect(part.completeConnect({ methodId: 'pat', redirectUri: REDIRECT })).rejects.toMatchObject(refusal);
    expect(sent).toEqual([]);
  });

  it('keeps an outage and a rate limit apart from a refusal', async () => {
    const down = at('https://gitlab.com', '/user', 503, {});
    await expect(connectWith(connectOf([down]).part, 'pat')).rejects.toMatchObject({ code: 'unavailable' });
    const limited = at('https://gitlab.com', '/personal_access_tokens/self', 429, {}, { 'retry-after': '30' });
    await expect(connectWith(connectOf([user, limited]).part, 'pat')).rejects.toMatchObject({ code: 'rate_limited' });
    const projectDown = at('https://gitlab.com', '/projects/3', 503, {});
    await expect(
      connectWith(connectOf([userOf('user.project-bot.json'), selfOf(), projectDown]).part, 'bot'),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('accepts a token with more scopes and lists them', async () => {
    const { part } = connectOf([user, selfOf({ scopes: ['api', 'read_user', 'write_repository'] })]);
    const done = await connectWith(part, 'pat');
    expect(done.displayValues).toContainEqual({ label: 'Scopes', value: 'api, read_user, write_repository' });
  });

  it('cuts a long scope list to 200 characters ending in an ellipsis', async () => {
    const many = Array.from({ length: 30 }, (_, i) => `scope_number_${String(i).padStart(2, '0')}`);
    const { part } = connectOf([user, selfOf({ scopes: ['api', 'write_repository', ...many] })]);
    const scopes = (await connectWith(part, 'pat')).displayValues?.find((v) => v.label === 'Scopes')?.value ?? '';
    expect(scopes).toHaveLength(200);
    expect(scopes.endsWith('…')).toBe(true);
  });

  it.each([
    ['https://gitlab.com', {}],
    ['https://git.example.com/gitlab', { GITLAB_BASE_URL: 'https://git.example.com/gitlab/' }],
  ])('uses the host %s for every request and manage link, with both methods', async (base, config) => {
    const bot = connectOf([userOf('user.project-bot.json', base), selfOf({}, base), projectOf({}, base)], config);
    const doneBot = await connectWith(bot.part, 'bot');
    expect(bot.sent.length).toBeLessThanOrEqual(3);
    expect(bot.sent.every((s) => s.url.startsWith(`${base}/api/v4/`))).toBe(true);
    expect(doneBot.manageUrl).toBe(`${base}/acme/widgets/-/settings/access_tokens`);
    const pat = connectOf([userOf('user.json', base), selfOf({}, base)], config);
    const donePat = await connectWith(pat.part, 'pat');
    expect(pat.sent.every((s) => s.url.startsWith(`${base}/api/v4/`))).toBe(true);
    expect(donePat.manageUrl).toBe(`${base}/-/user_settings/personal_access_tokens`);
  });
});

describe('checkConnection', () => {
  it('answers ok, reauth on 401 and unavailable on an outage', async () => {
    await expect(connectOf([user]).part.checkConnection(ctx)).resolves.toBe('ok');
    await expect(
      connectOf([{ method: 'GET', url: `${API}/user`, status: 401 }]).part.checkConnection(ctx),
    ).resolves.toBe('reauth');
    await expect(
      connectOf([{ method: 'GET', url: `${API}/user`, status: 503 }]).part.checkConnection(ctx),
    ).resolves.toBe('unavailable');
  });
});
