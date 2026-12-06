import { z } from 'zod';
import { PluginError, type CompletedConnection, type ConnectPart } from '@agentdesk/plugin-sdk';
import { BoardList } from './board';
import type { TrelloClient } from './client';

const MAX_HOOKS = 20;
const ExistingHooks = z.array(z.object({ callbackURL: z.string(), idModel: z.string() }));
const MANAGE_URL = 'https://trello.com/my/account';

export function createConnectPart(client: TrelloClient): ConnectPart {
  const boardOnly = { code: false, board: true };

  async function completeKey(fields: Record<string, string> | undefined): Promise<CompletedConnection> {
    const apiKey = fields?.apiKey?.trim();
    const token = fields?.token?.trim();
    if (!apiKey || !token) throw new PluginError('reauth');
    const member = await client.currentMember({ apiKey, token });
    return {
      externalId: member.id,
      accountName: member.username,
      capabilities: boardOnly,
      config: {},
      credential: { apiKey, token },
      actingAs: null,
      manageUrl: MANAGE_URL,
    };
  }

  async function completePerson(params: Record<string, string> | undefined): Promise<CompletedConnection> {
    const token = params?.token?.trim();
    if (!token) throw new PluginError('reauth');
    const apiKey = client.deploymentKey();
    const member = await client.currentMember({ apiKey, token });
    return {
      externalId: member.id,
      accountName: member.username,
      capabilities: boardOnly,
      config: {},
      credential: { apiKey, token },
      actingAs: { login: member.username },
      manageUrl: MANAGE_URL,
    };
  }

  return {
    startConnect({ methodId, state, redirectUri }) {
      if (methodId === 'person') {
        return Promise.resolve().then(() => ({
          url: client.authorizeUrl({ state, redirectUri, scope: 'read,write', expiration: 'never' }),
        }));
      }
      return Promise.reject(new PluginError('not_found'));
    },

    completeConnect({ methodId, params, fields }) {
      if (methodId === 'key') return completeKey(fields);
      if (methodId === 'person') return completePerson(params);
      return Promise.reject(new PluginError('not_found'));
    },

    async checkConnection(ctx) {
      try {
        await client.currentMember(client.authFor(ctx));
        return 'ok';
      } catch (e) {
        return e instanceof PluginError && e.code === 'reauth' ? 'reauth' : 'unavailable';
      }
    },

    /**
     * Only for a connection made with the deployment's own key (the app secret signs the deliveries); others poll.
     * One webhook per open board, signed by Trello with the app secret (the per-connection secret is not used). A board
     * that already has a webhook for this URL is left alone: a second one would only deliver every event twice. At most
     * MAX_HOOKS boards get one; with more open boards it fails with `unavailable` after registering those.
     */
    async registerWebhook(ctx, { url }) {
      const auth = client.authFor(ctx);
      // Trello signs with the secret of the app that owns the key. A pasted key is another app's, so its deliveries could
      // never verify (401): leave that connection to polling instead of registering hooks that only fail.
      if (!client.config.apiSecret || auth.apiKey !== client.config.apiKey) return;
      const res = await client.request(auth, 'GET', '/members/me/boards', {
        query: { filter: 'open', fields: 'id,name' },
      });
      const boards = client.parse(BoardList, res.data);
      const targets = boards.slice(0, MAX_HOOKS);
      if (targets.length === 0) throw new PluginError('not_found');
      const existing = client.parse(
        ExistingHooks,
        (await client.request(auth, 'GET', `/tokens/${encodeURIComponent(auth.token)}/webhooks`)).data,
      );
      for (const board of targets) {
        if (existing.some((h) => h.callbackURL === url && h.idModel === board.id)) continue;
        await client.request(auth, 'POST', '/webhooks', {
          body: { callbackURL: url, idModel: board.id, description: 'Agent Desk' },
        });
      }
      // The first MAX_HOOKS boards are covered. The caller logs this error (it never fails the connect), so the boards
      // past the limit, which have no webhook and rely on polling, are logged instead of being dropped silently.
      if (boards.length > MAX_HOOKS) throw new PluginError('unavailable');
    },
  };
}
