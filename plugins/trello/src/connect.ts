import { z } from 'zod';
import { PluginError, type CompletedConnection, type ConnectPart } from '@agentdesk/plugin-sdk';
import type { TrelloClient } from './client';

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

  return {
    // The only method is a form: there is no redirect flow to start.
    startConnect() {
      return Promise.reject(new PluginError('not_found'));
    },

    completeConnect({ methodId, fields }) {
      if (methodId === 'key') return completeKey(fields);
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
     * One webhook for one board (`path` is the board id), signed by Trello with the app secret (the per-connection
     * secret is not used). Only a connection made with the deployment's own key can verify those deliveries, so a
     * missing app secret or a pasted key skips the whole connection. A board that already has a webhook for this URL
     * is left alone: a second one would only deliver every event twice. No other board is listed or touched.
     */
    async registerWebhookTarget(ctx, { url, path: boardId }) {
      const auth = client.authFor(ctx);
      if (!client.config.apiSecret) return { status: 'skipped', reason: 'secret_missing', scope: 'connection' };
      if (auth.apiKey !== client.config.apiKey) {
        return { status: 'skipped', reason: 'key_not_deployment', scope: 'connection' };
      }
      const existing = client.parse(
        ExistingHooks,
        (await client.request(auth, 'GET', `/tokens/${encodeURIComponent(auth.token)}/webhooks`)).data,
      );
      if (!existing.some((h) => h.callbackURL === url && h.idModel === boardId)) {
        await client.request(auth, 'POST', '/webhooks', {
          body: { callbackURL: url, idModel: boardId, description: 'Agent Desk' },
        });
      }
      return { status: 'registered', scope: 'target' };
    },
  };
}
