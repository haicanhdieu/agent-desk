import { PluginError, type IdentityPart } from '@agentdesk/plugin-sdk';
import type { TrelloClient } from './client';

/** Linking a Trello account: the person authorizes on Trello, and only their id and username are kept. */
export function createIdentityPart(client: TrelloClient): IdentityPart {
  return {
    startLink({ state, redirectUri }) {
      return Promise.resolve().then(() => ({
        url: client.authorizeUrl({ state, redirectUri, scope: 'read', expiration: '1hour' }),
      }));
    },

    async completeLink({ params }) {
      const token = params.token?.trim();
      if (!token) throw new PluginError('reauth');
      const member = await client.currentMember({ apiKey: client.deploymentKey(), token });
      return { externalId: member.id, login: member.username };
    },
  };
}
