import { PluginError, type DirectoryPart, type ProviderUser } from '@agentdesk/plugin-sdk';
import { z } from 'zod';
import { boardSegment, type TrelloClient } from './client';

/** At most this many open boards are read for one listing. */
const MAX_BOARDS = 20;
const MEMBER_FIELDS = 'id,username,fullName';
/** A Trello member id (24 hex) or username (letters, digits, underscore). `me` would mean the credential's own member. */
const MEMBER_REF = /^[A-Za-z0-9_]{1,64}$/;

const Boards = z.array(z.object({ id: z.string().min(1) }));
const Member = z.object({
  id: z.string().min(1),
  username: z.string().min(1),
  fullName: z.string().nullish(),
});
type Member = z.infer<typeof Member>;
const Members = z.array(Member);

function toProviderUser(m: Member): ProviderUser {
  return { providerUserId: m.id, login: m.username, displayName: m.fullName?.trim() || m.username };
}

/** People the connection's token can see: the members of its open boards, or of the one board named by the scope. */
export function createDirectoryPart(client: TrelloClient): DirectoryPart {
  async function boardIds(ctx: Parameters<DirectoryPart['listUsers']>[0], scope: string): Promise<string[]> {
    if (scope) return [boardSegment(scope)];
    const res = await client.request(client.authFor(ctx), 'GET', '/members/me/boards', {
      query: { filter: 'open', fields: 'id' },
    });
    return client
      .parse(Boards, res.data)
      .map((b) => b.id)
      .slice(0, MAX_BOARDS);
  }

  return {
    async listUsers(ctx, { scope, search, limit }) {
      const auth = client.authFor(ctx);
      const needle = search?.trim().toLowerCase();
      const found = new Map<string, Member>();
      for (const board of await boardIds(ctx, scope)) {
        if (found.size >= limit) break;
        const res = await client.request(auth, 'GET', `/boards/${board}/members`, {
          query: { fields: MEMBER_FIELDS },
        });
        for (const m of client.parse(Members, res.data)) {
          const matches =
            !needle || m.username.toLowerCase().includes(needle) || (m.fullName ?? '').toLowerCase().includes(needle);
          if (matches && !found.has(m.id)) found.set(m.id, m);
        }
      }
      return [...found.values()].slice(0, Math.max(limit, 0)).map(toProviderUser);
    },

    async lookupUser(ctx, { ref }) {
      if (!MEMBER_REF.test(ref) || ref.toLowerCase() === 'me') return null;
      try {
        const res = await client.request(client.authFor(ctx), 'GET', `/members/${ref}`, {
          query: { fields: MEMBER_FIELDS },
        });
        return toProviderUser(client.parse(Member, res.data));
      } catch (e) {
        if (e instanceof PluginError && e.code === 'not_found') return null;
        throw e;
      }
    },
  };
}
