import { PluginError } from '@agentdesk/plugin-sdk';
import type { FakeStore, NewComment, PostedComment, StoredComment, StoredTicket } from './store';
import { accountNumber } from './identity';

/** The state store the controls act on: the api builds one over the same folder and clock as the plugins. */
export { FakeStore, parseTicketNumber } from './store';
export type { NewComment, PostedComment, RefStyle, StoredComment, StoredTicket } from './store';

/**
 * Dev-only controls over the fake state, for the API's `/dev/fake` routes and e2e helpers. Not part of the plugin
 * contract: the host never calls them.
 */
export function fakeDevControls(store: FakeStore) {
  return {
    /** The connection's credential is now rejected: board and code calls throw `reauth`. */
    revoke: (externalId: string): Promise<void> => store.setRevoked(externalId, true),
    restore: (externalId: string): Promise<void> => store.setRevoked(externalId, false),
    addTicket: (t: StoredTicket): Promise<void> => store.addTicket(t),
    addComment: (c: NewComment): Promise<StoredComment> => store.addComment(c),
    /** Comments the desk itself posted, oldest first. */
    posted: (): Promise<PostedComment[]> => store.listPosted(),
    /**
     * Where the dev authorize page sends the browser back to: the `redirect_uri` the plugin put in the start URL,
     * carrying the `state` and the chosen `account` number (1 when none).
     */
    authorizeRedirect(query: Record<string, string | undefined>): string {
      const { state, redirect_uri: redirectUri } = query;
      if (!state || !redirectUri || !URL.canParse(redirectUri)) throw new PluginError('unavailable');
      const url = new URL(redirectUri);
      url.searchParams.set('state', state);
      url.searchParams.set('account', String(accountNumber(query.account)));
      return url.toString();
    },
  };
}

export type FakeDevControls = ReturnType<typeof fakeDevControls>;
