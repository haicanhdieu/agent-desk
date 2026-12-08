import { z } from 'zod';
import { PluginError, type CompletedConnection, type ConnectPart } from '@agentdesk/plugin-sdk';
import { parseSite, type JiraClient, type Target } from './client';

const TOKENS_URL = 'https://id.atlassian.com/manage-profile/security/api-tokens';
const ExistingHooks = z.array(z.object({ url: z.string() }));

/**
 * An accountId is the same on every site the person can reach, so the connection's external id carries the site host:
 * a second site never matches (and takes over) the first site's connection.
 */
function siteExternalId(siteUrl: string, accountId: string): string {
  return `${new URL(siteUrl).hostname}:${accountId}`;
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

  return {
    // Every method is a form: there is no redirect to start.
    startConnect() {
      return Promise.reject(new PluginError('not_found'));
    },

    completeConnect({ methodId, fields }) {
      if (methodId === 'token') return completeToken(fields);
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
