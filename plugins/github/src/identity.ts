import { PluginError, type IdentityPart } from '@agentdesk/plugin-sdk';
import type { GithubClient } from './client';

/** Linking a GitHub account: the person authorizes on GitHub, and only their id and login are kept. */
export function createIdentityPart(client: GithubClient): IdentityPart {
  return {
    startLink({ state, redirectUri, selectAccount }) {
      return Promise.resolve().then(() => ({
        url: client.authorizeUrl({
          state,
          redirectUri,
          scope: 'read:user',
          ...(selectAccount ? { selectAccount } : {}),
        }),
      }));
    },

    async completeLink({ params, redirectUri }) {
      const code = params.code;
      if (!code) throw new PluginError('reauth');
      const tokens = await client.oauthExchange({ code, redirectUri });
      const user = await client.currentUser(tokens.accessToken);
      return { externalId: String(user.id), login: user.login };
    },
  };
}
