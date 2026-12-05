import { z } from 'zod';
import { PluginError, type CompletedConnection, type ConnectPart, type Credential } from '@agentdesk/plugin-sdk';
import type { GithubClient } from './client';

const UserInstallations = z.object({
  installations: z.array(
    z.object({
      id: z.number().int(),
      account: z.object({ login: z.string().min(1), type: z.string().optional() }).nullable(),
    }),
  ),
});

const AdminRepos = z.array(
  z.object({
    full_name: z.string().regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/),
    permissions: z.object({ admin: z.boolean() }).optional(),
  }),
);
const RepoHooks = z.array(z.object({ config: z.object({ url: z.string().optional() }).optional() }));
/** Hooks need repository admin; a token or person connection registers on the most recently pushed ones at most. */
const MAX_HOOKS = 20;

const DIGITS = /^[1-9]\d{0,17}$/;

function manageUrl(login: string, type: string | undefined, id: string): string {
  return type === 'Organization'
    ? `https://github.com/organizations/${login}/settings/installations/${id}`
    : `https://github.com/settings/installations/${id}`;
}

function personCredential(i: {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: string | null;
}): Credential {
  return {
    token: i.accessToken,
    ...(i.refreshToken ? { refreshToken: i.refreshToken } : {}),
    ...(i.expiresAt ? { expiresAt: i.expiresAt } : {}),
  };
}

export function createConnectPart(client: GithubClient): ConnectPart {
  const both = { code: true, board: true };

  /**
   * The App callback runs its own user authorization: the code is exchanged, the user's token proves which installations
   * they can see, and is dropped. It is never a sign-in token, and nothing of it is stored (BR-38).
   */
  async function completeApp(
    params: Record<string, string> | undefined,
    redirectUri: string,
  ): Promise<CompletedConnection> {
    const code = params?.code;
    const installationId = params?.installation_id;
    if (!code || !installationId || !DIGITS.test(installationId)) throw new PluginError('reauth');
    const tokens = await client.oauthExchange({ code, redirectUri });
    const res = await client.request({ kind: 'bearer', token: tokens.accessToken }, 'GET', '/user/installations', {
      query: { per_page: 100 },
    });
    const found = client.parse(UserInstallations, res.data).installations.find((i) => String(i.id) === installationId);
    if (!found?.account) throw new PluginError('reauth');
    return {
      externalId: installationId,
      accountName: found.account.login,
      capabilities: both,
      config: {},
      credential: {},
      actingAs: null,
      manageUrl: manageUrl(found.account.login, found.account.type, installationId),
    };
  }

  async function completeToken(fields: Record<string, string> | undefined): Promise<CompletedConnection> {
    const token = fields?.token?.trim();
    if (!token) throw new PluginError('reauth');
    const user = await client.currentUser(token);
    return {
      externalId: String(user.id),
      accountName: user.login,
      capabilities: both,
      config: {},
      credential: { token },
      actingAs: null,
      manageUrl: 'https://github.com/settings/tokens',
    };
  }

  async function completePerson(
    params: Record<string, string> | undefined,
    redirectUri: string,
  ): Promise<CompletedConnection> {
    const code = params?.code;
    if (!code) throw new PluginError('reauth');
    const tokens = await client.oauthExchange({ code, redirectUri });
    const user = await client.currentUser(tokens.accessToken);
    return {
      externalId: String(user.id),
      accountName: user.login,
      capabilities: both,
      config: {},
      credential: personCredential(tokens),
      actingAs: { login: user.login },
      manageUrl: 'https://github.com/settings/applications',
    };
  }

  return {
    startConnect({ methodId, state, redirectUri }) {
      if (methodId === 'app') {
        const slug = client.config.GITHUB_APP_SLUG;
        if (!slug) return Promise.reject(new PluginError('unavailable'));
        const url = new URL(`https://github.com/apps/${encodeURIComponent(slug)}/installations/new`);
        url.searchParams.set('state', state);
        return Promise.resolve({ url: url.toString() });
      }
      if (methodId === 'person') {
        return Promise.resolve().then(() => ({ url: client.authorizeUrl({ state, redirectUri, scope: 'repo' }) }));
      }
      return Promise.reject(new PluginError('not_found'));
    },

    completeConnect({ methodId, params, fields, redirectUri }) {
      if (methodId === 'app') return completeApp(params, redirectUri);
      if (methodId === 'token') return completeToken(fields);
      if (methodId === 'person') return completePerson(params, redirectUri);
      return Promise.reject(new PluginError('not_found'));
    },

    async checkConnection(ctx) {
      try {
        const auth = client.authFor(ctx);
        if (auth.kind === 'bearer') await client.request(auth, 'GET', '/user');
        else await client.request(auth, 'GET', '/installation/repositories', { query: { per_page: 1 } });
        return 'ok';
      } catch (e) {
        return e instanceof PluginError && e.code === 'reauth' ? 'reauth' : 'unavailable';
      }
    },

    async refreshCredential(ctx) {
      const refreshToken = ctx.credential.refreshToken;
      if (!refreshToken) throw new PluginError('reauth');
      const tokens = await client.oauthExchange({ refreshToken });
      return {
        credential: personCredential({ ...tokens, refreshToken: tokens.refreshToken ?? refreshToken }),
        expiresAt: tokens.expiresAt,
      };
    },

    credentialExpiresAt(credential) {
      return credential.expiresAt ?? null;
    },

    /**
     * One `issue_comment` hook, signed with the secret, on each repository the credential administers. A repository that
     * already has a hook for this URL is left alone: the URL names the connection and a reconnect keeps its secret.
     */
    async registerWebhook(ctx, { url, secret }) {
      const auth = client.authFor(ctx);
      if (auth.kind !== 'bearer') throw new PluginError('not_found');
      const res = await client.request(auth, 'GET', '/user/repos', {
        query: { per_page: 100, sort: 'pushed', affiliation: 'owner,organization_member' },
      });
      const targets = client
        .parse(AdminRepos, res.data)
        .filter((r) => r.permissions?.admin === true)
        .slice(0, MAX_HOOKS);
      if (targets.length === 0) throw new PluginError('not_found');
      for (const target of targets) {
        const hooks = client.parse(
          RepoHooks,
          (await client.request(auth, 'GET', `/repos/${target.full_name}/hooks`, { query: { per_page: 100 } })).data,
        );
        if (hooks.some((h) => h.config?.url === url)) continue;
        await client.request(auth, 'POST', `/repos/${target.full_name}/hooks`, {
          body: {
            name: 'web',
            active: true,
            events: ['issue_comment'],
            config: { url, content_type: 'json', secret, insecure_ssl: '0' },
          },
        });
      }
    },
  };
}
