import { z } from 'zod';
import { PluginError, type CompletedConnection, type ConnectPart, type Credential } from '@agentdesk/plugin-sdk';
import { API_ORIGIN, cloudApiBase, parseSite, type JiraClient, type Target } from './client';

export const OAUTH_SCOPE = 'read:jira-work write:jira-work read:me offline_access';
const TOKENS_URL = 'https://id.atlassian.com/manage-profile/security/api-tokens';
const APPS_URL = 'https://id.atlassian.com/manage-profile/apps';

const Resources = z.array(
  z.object({
    id: z.string().min(1),
    url: z.string().min(1),
    name: z.string().min(1),
    scopes: z.array(z.string()).optional(),
  }),
);
const ExistingHooks = z.array(z.object({ url: z.string() }));

/**
 * An accountId is the same on every site the person can reach, so the connection's external id carries the site host:
 * a second site never matches (and takes over) the first site's connection.
 */
function siteExternalId(siteUrl: string, accountId: string): string {
  return `${new URL(siteUrl).hostname}:${accountId}`;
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

export function createConnectPart(client: JiraClient): ConnectPart {
  const boardOnly = { code: false, board: true };

  async function completeToken(fields: Record<string, string> | undefined): Promise<CompletedConnection> {
    const email = fields?.email?.trim();
    const apiToken = fields?.apiToken?.trim();
    if (!email || !apiToken) throw new PluginError('reauth');
    // The site comes from the person typing it, so it is pinned to Atlassian Cloud before a token is sent to it.
    const siteUrl = parseSite(fields?.site ?? '');
    if (!siteUrl) throw new PluginError('not_found');
    const target: Target = {
      apiBase: siteUrl,
      authorization: `Basic ${Buffer.from(`${email}:${apiToken}`).toString('base64')}`,
    };
    const me = await client.myself(target);
    return {
      externalId: siteExternalId(siteUrl, me.accountId),
      accountName: new URL(siteUrl).hostname,
      capabilities: boardOnly,
      config: { apiBase: siteUrl, siteUrl },
      credential: { email, apiToken },
      actingAs: null,
      manageUrl: TOKENS_URL,
    };
  }

  async function completePerson(
    params: Record<string, string> | undefined,
    redirectUri: string,
  ): Promise<CompletedConnection> {
    const code = params?.code;
    if (!code) throw new PluginError('reauth');
    const tokens = await client.oauthExchange({ code, redirectUri });
    const authorization = `Bearer ${tokens.accessToken}`;
    const resources = client.parse(
      Resources,
      (await client.request({ apiBase: API_ORIGIN, authorization }, 'GET', '/oauth/token/accessible-resources')).data,
    );
    let site: { apiBase: string; siteUrl: string; name: string } | null = null;
    for (const r of resources) {
      const apiBase = cloudApiBase(r.id);
      const siteUrl = parseSite(r.url);
      const jira = !r.scopes || r.scopes.some((s) => s.includes('jira'));
      if (apiBase && siteUrl && jira) {
        site = { apiBase, siteUrl, name: r.name };
        break;
      }
    }
    if (!site) throw new PluginError('not_found');
    const me = await client.myself({ apiBase: site.apiBase, authorization });
    return {
      externalId: siteExternalId(site.siteUrl, me.accountId),
      accountName: site.name,
      capabilities: boardOnly,
      config: { apiBase: site.apiBase, siteUrl: site.siteUrl },
      credential: personCredential(tokens),
      actingAs: { login: me.displayName },
      manageUrl: APPS_URL,
    };
  }

  return {
    startConnect({ methodId, state, redirectUri }) {
      if (methodId === 'person') {
        return Promise.resolve().then(() => ({ url: client.authorizeUrl({ state, redirectUri, scope: OAUTH_SCOPE }) }));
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
        await client.myself(client.targetFor(ctx).target);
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
     * One comment_created webhook for the whole site, carrying the secret, so each delivery is signed
     * (`X-Hub-Signature`). `path` (a project key or empty) is ignored: the site hook covers every board, so a second
     * board adds no hook. A webhook that already points at this URL is left alone: the URL names the connection and a
     * reconnect keeps its secret.
     */
    async registerWebhookTarget(ctx, { url, secret }) {
      const { target } = client.targetFor(ctx);
      const path = '/rest/webhooks/1.0/webhook';
      const existing = client.parse(ExistingHooks, (await client.request(target, 'GET', path)).data);
      if (!existing.some((h) => h.url === url)) {
        await client.request(target, 'POST', path, {
          body: { name: 'Agent Desk', url, events: ['comment_created'], excludeBody: false, secret },
        });
      }
      return { status: 'registered', scope: 'account' };
    },
  };
}
