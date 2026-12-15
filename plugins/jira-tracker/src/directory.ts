import { z } from 'zod';
import { PluginError, type DirectoryPart, type ProviderUser } from '@agentdesk/plugin-sdk';
import type { JiraClient } from './client';

const PAGE = 100;
/** Atlassian account ids are opaque; this is the shape of the ones that exist (`5b10...`, `70121:uuid`). */
const ACCOUNT_ID = /^[A-Za-z0-9:_-]{1,128}$/;

const Person = z.object({
  accountId: z.string().min(1),
  displayName: z.string().optional(),
  accountType: z.string().optional(),
  active: z.boolean().optional(),
});
type Person = z.infer<typeof Person>;
const People = z.array(Person);

/** A person who can be mapped: an Atlassian account, not an app or a customer (accountType must be 'atlassian'). */
export function isAtlassianPerson(user: { accountType?: string | null | undefined }): boolean {
  return user.accountType === 'atlassian';
}

/** The id to trigger runs by: set only for an Atlassian person, so an app or customer comment never maps to anyone. */
export function atlassianAuthorId(
  author: { accountId?: string | undefined; accountType?: string | null | undefined } | null | undefined,
): string | undefined {
  return author?.accountId && isAtlassianPerson(author) ? author.accountId : undefined;
}

/**
 * Whether a comment author is the connection's own account. The connection's external id is `<site host>:<accountId>`;
 * the author is matched on the stable account id, never on the display name, whatever the account type. An unknown
 * connection account or an author without an id is not the desk.
 */
export function isDeskAccount(
  author: { accountId?: string | undefined } | null | undefined,
  connectionExternalId: string | undefined,
): boolean {
  const deskAccountId = connectionExternalId?.replace(/^[a-z0-9-]+(\.[a-z0-9-]+)+:/i, '');
  return !!deskAccountId && !!author?.accountId && author.accountId === deskAccountId;
}

function mappable(p: Person): boolean {
  return isAtlassianPerson(p) && p.active !== false;
}

function toProviderUser(p: Person): ProviderUser {
  const name = p.displayName?.trim() || p.accountId;
  return { providerUserId: p.accountId, login: name, displayName: name };
}

/** Jira has no login: the display name stands in for it, and the account id is what a comment carries. */
export function createDirectoryPart(client: JiraClient): DirectoryPart {
  return {
    async listUsers(ctx, { search, limit }) {
      const { target } = client.targetFor(ctx);
      const text = search?.trim();
      // A missing "Browse users and groups" permission answers 403, which the client maps to a reauthorization.
      const res = text
        ? await client.request(target, 'GET', '/rest/api/3/user/search', {
            query: { query: text, maxResults: PAGE },
          })
        : await client.request(target, 'GET', '/rest/api/3/users/search', { query: { maxResults: PAGE } });
      return client.parse(People, res.data).filter(mappable).slice(0, Math.max(limit, 0)).map(toProviderUser);
    },

    async lookupUser(ctx, { ref }) {
      if (!ACCOUNT_ID.test(ref)) return null;
      const { target } = client.targetFor(ctx);
      try {
        const res = await client.request(target, 'GET', '/rest/api/3/user', { query: { accountId: ref } });
        const person = client.parse(Person, res.data);
        return mappable(person) ? toProviderUser(person) : null;
      } catch (e) {
        if (e instanceof PluginError && e.code === 'not_found') return null;
        throw e;
      }
    },
  };
}
