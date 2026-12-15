import { z } from 'zod';
import { PluginError, type DirectoryPart, type ProviderUser } from '@agentdesk/plugin-sdk';
import type { GitlabClient } from './client';

/** Sources read per list call and members read per source: the directory stays one bounded burst of requests. */
const MAX_SOURCES = 20;
const MEMBERS_PER_SOURCE = 100;
/** The Guest role: every group the token is a member of. */
const ANY_ACCESS = 10;
const NUMERIC_ID = /^[0-9]{1,18}$/;
const BOT_USERNAME = /^(?:project|group)_\d+_bot/;

const Source = z.array(z.object({ id: z.number().int() }));
const DirectoryUser = z.object({
  id: z.number().int(),
  username: z.string().min(1),
  name: z.string(),
  state: z.string().optional(),
  bot: z.boolean().optional(),
});
const DirectoryUsers = z.array(DirectoryUser);

/** A person who signs in: not the ghost user, not a project or group access-token bot. */
export function isHumanAccount(user: { username: string; bot?: boolean | undefined }): boolean {
  return user.bot !== true && user.username.toLowerCase() !== 'ghost' && !BOT_USERNAME.test(user.username);
}

/**
 * The id of a note author that may be mapped to a desk user, or `undefined` for a deleted account (no author), the
 * ghost user and bots: they have no one to map to.
 */
export function humanAuthorId(
  author: { id: number; username: string; bot?: boolean | undefined } | null | undefined,
): string | undefined {
  return author && isHumanAccount(author) ? String(author.id) : undefined;
}

/**
 * The numeric id of the user a connection acts as. A personal or service token connection is named by that id
 * (`externalId`). A project or group token connection is named `project:<id>` / `group:<id>`, so the token user's id is
 * saved in its non-secret `config.userId` at connect; a connection saved without it has none, so no author is the desk.
 */
export function deskUserIdOf(connection: { externalId: string; config?: Record<string, unknown> }): string | undefined {
  if (!/^(project|group):\d+$/.test(connection.externalId)) return connection.externalId;
  const saved = connection.config?.userId;
  return typeof saved === 'string' && saved !== '' ? saved : undefined;
}

/**
 * Whether a note author is the connection's own user, matched on the numeric user id (see `deskUserIdOf`), never on
 * the username or the bot flag: a person can hold a name that looks like the bot's.
 */
export function isDeskUser(
  author: { id: number; username?: string; bot?: boolean | undefined } | null | undefined,
  deskUserId: string | undefined,
): boolean {
  if (!deskUserId || !author) return false;
  return String(author.id) === deskUserId;
}

/** The `authorId` property of a ticket event, absent when the author cannot be mapped. */
export function authorIdField(author: { id: number; username: string; bot?: boolean | undefined } | null | undefined): {
  authorId?: string;
} {
  const authorId = humanAuthorId(author);
  return authorId === undefined ? {} : { authorId };
}

function toProviderUser(user: z.infer<typeof DirectoryUser>): ProviderUser | null {
  if (!isHumanAccount(user) || (user.state !== undefined && user.state !== 'active')) return null;
  return { providerUserId: String(user.id), login: user.username, displayName: user.name };
}

/** The people of the connection's own reach: members of the groups and projects its token can see. */
export function createDirectoryPart(client: GitlabClient): DirectoryPart {
  async function sources(token: string, path: '/groups' | '/projects'): Promise<number[]> {
    const query: Record<string, number | boolean> =
      path === '/groups' ? { min_access_level: ANY_ACCESS } : { membership: true };
    const res = await client.request(token, 'GET', path, { query: { ...query, per_page: MAX_SOURCES } });
    return client.parse(Source, res.data).map((s) => s.id);
  }

  return {
    // The connection's reach is the scope: GitLab members are read from every group and project the token sees.
    async listUsers(ctx, { search, limit }) {
      const token = client.tokenFor(ctx);
      const groups = await sources(token, '/groups');
      const projects = await sources(token, '/projects');
      const found = new Map<string, ProviderUser>();
      const origins = [...groups.map((id) => `/groups/${id}`), ...projects.map((id) => `/projects/${id}`)];
      for (const origin of origins) {
        if (found.size >= limit) break;
        const res = await client.request(token, 'GET', `${origin}/members/all`, {
          query: { per_page: MEMBERS_PER_SOURCE, ...(search ? { query: search } : {}) },
        });
        for (const user of client.parse(DirectoryUsers, res.data)) {
          const mapped = toProviderUser(user);
          if (mapped && !found.has(mapped.providerUserId) && found.size < limit)
            found.set(mapped.providerUserId, mapped);
        }
      }
      return [...found.values()];
    },

    async lookupUser(ctx, { ref }) {
      const token = client.tokenFor(ctx);
      try {
        if (NUMERIC_ID.test(ref)) {
          const res = await client.request(token, 'GET', `/users/${ref}`);
          return toProviderUser(client.parse(DirectoryUser, res.data));
        }
        const res = await client.request(token, 'GET', '/users', { query: { username: ref } });
        const [first] = client.parse(DirectoryUsers, res.data);
        return first ? toProviderUser(first) : null;
      } catch (e) {
        if (e instanceof PluginError && e.code === 'not_found') return null;
        throw e;
      }
    },
  };
}
