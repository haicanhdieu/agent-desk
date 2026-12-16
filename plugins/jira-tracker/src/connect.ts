import { PluginError, type CompletedConnection, type ConnectPart } from '@agentdesk/plugin-sdk';
import { cloudApiBase, isForbidden, parseSite, type JiraClient } from './client';

const TOKENS_URL = 'https://id.atlassian.com/manage-profile/security/api-tokens';

/**
 * An accountId is the same on every site the person can reach, so the connection's external id carries the site host:
 * a second site never matches (and takes over) the first site's connection.
 */
function siteExternalId(siteUrl: string, accountId: string): string {
  return `${new URL(siteUrl).hostname}:${accountId}`;
}

export function createConnectPart(client: JiraClient): ConnectPart {
  const boardOnly = { code: false, board: true };
  const invalid = (field?: string, upstreamStatus?: number): PluginError =>
    new PluginError('conflict', {
      reason: 'setup_field_invalid',
      ...(field === undefined ? {} : { field }),
      ...(upstreamStatus === undefined ? {} : { upstreamStatus }),
    });

  /** Where the token works: the site itself, or for a scoped token the Atlassian gateway of that site. */
  async function probe(site: string, authorization: string): Promise<{ apiBase: string; accountId: string }> {
    let first: unknown;
    try {
      const me = await client.myself({ apiBase: site, authorization });
      return { apiBase: site, accountId: me.accountId };
    } catch (e) {
      first = e;
    }
    if (first instanceof PluginError && first.code === 'not_found') throw invalid('site');
    const refused = first instanceof PluginError && first.code === 'reauth';
    const forbidden = isForbidden(first);
    if (!refused && !forbidden) throw first;
    const cloudId = await client.tenantCloudId(site);
    const gateway = cloudId === null ? null : cloudApiBase(cloudId);
    if (gateway === null) throw forbidden ? invalid(undefined, 403) : invalid('site');
    try {
      const me = await client.myself({ apiBase: gateway, authorization });
      return { apiBase: gateway, accountId: me.accountId };
    } catch (e) {
      if (e instanceof PluginError && e.code === 'reauth')
        throw forbidden ? invalid(undefined, 403) : invalid('apiToken');
      if (isForbidden(e)) throw invalid(undefined, 403);
      // A gateway that does not know the cloud id: the site did not give a usable one.
      if (e instanceof PluginError && e.code === 'not_found') throw invalid('site');
      throw e;
    }
  }

  async function completeToken(fields: Record<string, string> | undefined): Promise<CompletedConnection> {
    const email = fields?.email?.trim();
    const apiToken = fields?.apiToken?.trim();
    const typedSite = fields?.site?.trim();
    if (!typedSite) throw invalid('site');
    if (!email) throw invalid('email');
    if (!apiToken) throw invalid('apiToken');
    // The site comes from the person typing it, so it is pinned to Atlassian Cloud before a token is sent to it.
    const siteUrl = parseSite(typedSite);
    if (!siteUrl) throw invalid('site');
    const authorization = `Basic ${Buffer.from(`${email}:${apiToken}`).toString('base64')}`;
    const { apiBase, accountId } = await probe(siteUrl, authorization);
    return {
      externalId: siteExternalId(siteUrl, accountId),
      accountName: new URL(siteUrl).hostname,
      capabilities: boardOnly,
      config: { apiBase, siteUrl },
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
  };
}
