import { z } from 'zod';
import { PluginError, type IdentityPart } from '@agentdesk/plugin-sdk';
import { API_ORIGIN, type JiraClient } from './client';

const Me = z.object({ account_id: z.string().min(1), name: z.string().min(1) });

/** Linking an Atlassian account: the person authorizes on Atlassian, and only the account id and name are kept. */
export function createIdentityPart(client: JiraClient): IdentityPart {
  return {
    startLink({ state, redirectUri }) {
      return Promise.resolve().then(() => ({
        url: client.authorizeUrl({ state, redirectUri, scope: 'read:me' }),
      }));
    },

    async completeLink({ params, redirectUri }) {
      const code = params.code;
      if (!code) throw new PluginError('reauth');
      const tokens = await client.oauthExchange({ code, redirectUri });
      const res = await client.request(
        { apiBase: API_ORIGIN, authorization: `Bearer ${tokens.accessToken}` },
        'GET',
        '/me',
      );
      const me = client.parse(Me, res.data);
      return { externalId: me.account_id, login: me.name };
    },
  };
}
