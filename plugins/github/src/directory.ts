import { z } from 'zod';
import { PluginError, type ConnectionContext, type DirectoryPart, type ProviderUser } from '@agentdesk/plugin-sdk';
import type { GithubClient } from './client';

/** GitHub's shared account for every deleted user. It is not a person and cannot be mapped. */
const GHOST_ID = 10137;
const GHOST_LOGIN = 'ghost';
const LOGIN = /^[A-Za-z0-9-]+$/;
const DIGITS = /^\d+$/;
const PAGE = 100;
const MAX_ORGS = 5;

const Person = z.object({
  login: z.string().min(1),
  id: z.number().int(),
  type: z.string().optional(),
  name: z.string().nullable().optional(),
});
type Person = z.infer<typeof Person>;
const People = z.array(Person);
const SearchResult = z.object({ items: People });
const Orgs = z.array(z.object({ login: z.string().min(1) }));
const Installation = z.object({ account: z.object({ login: z.string().min(1), type: z.string() }).nullable() });

/** A person who can be mapped: a real user, not a bot, an app account or the shared ghost of deleted users. */
export function isHumanUser(user: { login: string; id: number; type?: string | undefined }): boolean {
  return (user.type === undefined || user.type === 'User') && user.id !== GHOST_ID && user.login !== GHOST_LOGIN;
}

/** The id to trigger runs by: set only for a human, so a ghost, bot or app comment never maps to anyone. */
export function humanAuthorId(
  user: { login: string; id: number; type?: string | undefined } | null,
): string | undefined {
  return user !== null && isHumanUser(user) ? String(user.id) : undefined;
}

function toProviderUser(p: Person): ProviderUser {
  return { providerUserId: String(p.id), login: p.login, displayName: p.name?.trim() || p.login };
}

export function createDirectoryPart(client: GithubClient): DirectoryPart {
  /** Organizations whose people this connection reaches, and the connected user themself for a token. */
  async function reach(
    ctx: ConnectionContext,
  ): Promise<{ self: Person | null; orgs: string[]; userAccount: string | null }> {
    const auth = client.authOf(ctx);
    if (auth.kind === 'installation') {
      const res = await client.request(client.appAuthOf(ctx), 'GET', `/app/installations/${auth.id}`);
      const account = client.parse(Installation, res.data).account;
      if (!account) throw new PluginError('reauth');
      return account.type === 'Organization'
        ? { self: null, orgs: [account.login], userAccount: null }
        : { self: null, orgs: [], userAccount: account.login };
    }
    const me = client.parse(Person, (await client.request(auth, 'GET', '/user')).data);
    const orgs = client.parse(
      Orgs,
      (await client.request(auth, 'GET', '/user/orgs', { query: { per_page: MAX_ORGS } })).data,
    );
    return { self: me, orgs: orgs.map((o) => o.login).slice(0, MAX_ORGS), userAccount: null };
  }

  async function orgPeople(ctx: ConnectionContext, org: string): Promise<Person[]> {
    const auth = client.authOf(ctx);
    const base = `/orgs/${encodeURIComponent(org)}`;
    const members = client.parse(
      People,
      (await client.request(auth, 'GET', `${base}/members`, { query: { per_page: PAGE } })).data,
    );
    let outside: Person[] = [];
    try {
      outside = client.parse(
        People,
        (await client.request(auth, 'GET', `${base}/outside_collaborators`, { query: { per_page: PAGE } })).data,
      );
    } catch (e) {
      // Listing outside collaborators needs an owner; without it the members alone are the answer.
      if (!(e instanceof PluginError) || (e.code !== 'reauth' && e.code !== 'not_found')) throw e;
    }
    return [...members, ...outside];
  }

  return {
    async listUsers(ctx, { search, limit }) {
      const auth = client.authOf(ctx);
      const found = new Map<number, Person>();
      const add = (people: Person[]): void => {
        for (const p of people) if (isHumanUser(p) && !found.has(p.id)) found.set(p.id, p);
      };
      if (search?.trim()) {
        const res = await client.request(auth, 'GET', '/search/users', {
          query: { q: `${search.trim()} in:login type:user`, per_page: Math.min(Math.max(limit, 1), PAGE) },
        });
        add(client.parse(SearchResult, res.data).items);
      } else {
        const where = await reach(ctx);
        if (where.self) add([where.self]);
        if (where.userAccount) {
          const res = await client.request(auth, 'GET', `/users/${encodeURIComponent(where.userAccount)}`);
          add([client.parse(Person, res.data)]);
        }
        for (const org of where.orgs) add(await orgPeople(ctx, org));
      }
      return [...found.values()].slice(0, Math.max(limit, 0)).map(toProviderUser);
    },

    async lookupUser(ctx, { ref }) {
      const path = DIGITS.test(ref) ? `/user/${ref}` : LOGIN.test(ref) ? `/users/${encodeURIComponent(ref)}` : null;
      if (path === null) return null;
      try {
        const person = client.parse(Person, (await client.request(client.authOf(ctx), 'GET', path)).data);
        return isHumanUser(person) ? toProviderUser(person) : null;
      } catch (e) {
        if (e instanceof PluginError && e.code === 'not_found') return null;
        throw e;
      }
    },
  };
}
