import { PluginError, type CompletedConnection, type ConnectPart } from '@agentdesk/plugin-sdk';
import type { TrelloClient } from './client';

const MANAGE_URL = 'https://trello.com/my/account';

export function createConnectPart(client: TrelloClient): ConnectPart {
  const boardOnly = { code: false, board: true };
  const refuse = (field: 'apiKey' | 'token'): PluginError =>
    new PluginError('conflict', { reason: 'setup_field_invalid', field });

  /** Trello refused the pair: say which value, when the key alone can tell. Anything else is the generic reauth. */
  async function nameRefusedValue(apiKey: string): Promise<PluginError> {
    const probe = await client.probeKey(apiKey);
    if (probe === 'accepted') return refuse('token');
    if (probe === 'refused') return refuse('apiKey');
    return new PluginError('reauth');
  }

  async function completeKey(fields: Record<string, string> | undefined): Promise<CompletedConnection> {
    const apiKey = fields?.apiKey?.trim();
    const apiSecret = fields?.apiSecret?.trim();
    const token = fields?.token?.trim();
    if (!apiKey || !apiSecret || !token) throw new PluginError('reauth');
    // The Secret pasted where the token goes is the usual slip; no call is needed to see it.
    if (token === apiSecret) throw refuse('token');
    let member: Awaited<ReturnType<TrelloClient['currentMember']>>;
    try {
      member = await client.currentMember({ apiKey, token });
    } catch (e) {
      if (e instanceof PluginError && e.code === 'reauth' && e.upstreamStatus === 401) {
        throw await nameRefusedValue(apiKey);
      }
      throw e;
    }
    return {
      externalId: member.id,
      accountName: member.username,
      capabilities: boardOnly,
      config: {},
      credential: { apiKey, token },
      webhookSecret: apiSecret,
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
  };
}
