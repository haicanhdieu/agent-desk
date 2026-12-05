import { PluginError, type IdentityPart } from '@agentdesk/plugin-sdk';
import type { GitlabClient } from './client';

/** Linking a GitLab account: the person authorizes on GitLab, and only their id and username are kept. */
export function createIdentityPart(client: GitlabClient): IdentityPart {
  return {
    startLink({ state, redirectUri }) {
      return Promise.resolve().then(() => ({
        url: client.authorizeUrl({ state, redirectUri, scope: 'read_user' }),
      }));
    },

    async completeLink({ params, redirectUri }) {
      const code = params.code;
      if (!code) throw new PluginError('reauth');
      const tokens = await client.oauthExchange({ code, redirectUri });
      const user = await client.currentUser(tokens.accessToken);
      return { externalId: String(user.id), login: user.username };
    },
  };
}
