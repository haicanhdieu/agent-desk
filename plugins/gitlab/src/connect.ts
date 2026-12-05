import { PluginError, type CompletedConnection, type ConnectPart, type Credential } from '@agentdesk/plugin-sdk';
import { z } from 'zod';
import { ProjectList } from './board';
import type { GitlabClient } from './client';

const ExistingHooks = z.array(z.object({ url: z.string() }));
const HookTargets = z.array(z.object({ id: z.number().int(), path_with_namespace: z.string() }));
/** Hooks need the Maintainer role; the plugin registers on a few projects at most. */
const MAINTAINER = 40;
const MAX_HOOKS = 20;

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

export function createConnectPart(client: GitlabClient): ConnectPart {
  const both = { code: true, board: true };
  const base = client.config.baseUrl;

  /** The token's user, and the projects it reaches: a bot token (project or group) is named by its namespace. */
  async function completeToken(fields: Record<string, string> | undefined): Promise<CompletedConnection> {
    const token = fields?.token?.trim();
    if (!token) throw new PluginError('reauth');
    const user = await client.currentUser(token);
    const projects = client.parse(
      ProjectList,
      (
        await client.request(token, 'GET', '/projects', {
          query: { membership: true, order_by: 'last_activity_at', per_page: 20 },
        })
      ).data,
    );
    return {
      externalId: String(user.id),
      accountName: user.bot ? (projects[0]?.namespace?.full_path ?? user.username) : user.username,
      capabilities: both,
      config: {},
      credential: { token },
      actingAs: null,
      manageUrl: `${base}/-/user_settings/personal_access_tokens`,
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
      accountName: user.username,
      capabilities: both,
      config: {},
      credential: personCredential(tokens),
      actingAs: { login: user.username },
      manageUrl: `${base}/-/user_settings/applications`,
    };
  }

  return {
    startConnect({ methodId, state, redirectUri }) {
      if (methodId === 'person') {
        return Promise.resolve().then(() => ({ url: client.authorizeUrl({ state, redirectUri, scope: 'api' }) }));
      }
      return Promise.reject(new PluginError('not_found'));
    },

    completeConnect({ methodId, params, fields, redirectUri }) {
      if (methodId === 'token') return completeToken(fields);
      if (methodId === 'person') return completePerson(params, redirectUri);
      return Promise.reject(new PluginError('not_found'));
    },

    async checkConnection(ctx) {
      try {
        await client.request(client.tokenFor(ctx), 'GET', '/user');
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
     * One note-events hook, carrying the secret as its token, on each project the credential maintains. A project that
     * already has a hook for this URL is left alone: the URL names the connection and a reconnect keeps its secret, so
     * the old hook still verifies and a second one would only deliver every event twice.
     */
    async registerWebhook(ctx, { url, secret }) {
      const token = client.tokenFor(ctx);
      const res = await client.request(token, 'GET', '/projects', {
        query: { membership: true, min_access_level: MAINTAINER, per_page: MAX_HOOKS },
      });
      const targets = client.parse(HookTargets, res.data);
      if (targets.length === 0) throw new PluginError('not_found');
      for (const target of targets) {
        const existing = client.parse(
          ExistingHooks,
          (await client.request(token, 'GET', `/projects/${target.id}/hooks`)).data,
        );
        if (existing.some((h) => h.url === url)) continue;
        await client.request(token, 'POST', `/projects/${target.id}/hooks`, {
          body: { url, token: secret, note_events: true, enable_ssl_verification: true },
        });
      }
    },
  };
}
