import { PluginError } from '@agentdesk/plugin-sdk';
import type {
  DirectoryFailure,
  FakeStore,
  ManagedFailure,
  ManagedOp,
  Member,
  NewComment,
  PostedComment,
  StoredComment,
  StoredManagedHook,
  StoredTicket,
} from './store';
import { accountNumber } from './connect';

/** The state store the controls act on: the api builds one over the same folder and clock as the plugins. */
export { FakeStore, parseTicketNumber, parseWebhookOutcome } from './store';
export type {
  DirectoryFailure,
  ManagedFailure,
  ManagedOp,
  Member,
  NewComment,
  PostedComment,
  RefStyle,
  StoredComment,
  StoredManagedHook,
  StoredTicket,
} from './store';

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
    /**
     * Scripts what registering a webhook does for a connection (`path` omitted: all its paths):
     * `registered | failed:<code> | skipped:<reason>[:connection] | rate_limited:<seconds>`. A bad outcome throws.
     */
    setWebhookOutcome: (externalId: string, o: { path?: string; outcome: string }): Promise<void> =>
      store.setWebhookOutcome(externalId, o),
    /** The hooks registered for a connection, oldest first. */
    hooks: (externalId: string): Promise<{ path: string; url: string }[]> => store.hooks(externalId),
    /** Deletes a managed webhook at the provider, as if someone removed it there: it vanishes from lists and remove is not found. */
    deleteManagedHook: async (externalId: string, id: string): Promise<void> => {
      await store.removeManagedHook({ externalId, id });
    },
    /** Every later managed-webhook `create`, `remove` or `list` for the connection throws `failure`; null clears it. */
    failManagedWebhook: (externalId: string, op: ManagedOp, failure: ManagedFailure | null): Promise<void> =>
      store.setManagedFailure(externalId, op, failure),
    /** The managed webhooks of a connection, oldest first (the creating token is a hash). */
    managedHooks: (externalId: string): Promise<StoredManagedHook[]> => store.managedHooks(externalId),
    /** The provider's member list (people, bots, apps, ghosts) the directory reads. */
    setMembers: (members: Member[]): Promise<void> => store.setMembers(members),
    /** Every directory call now fails as a refused credential (`reauth`) or an outage (`unavailable`); null clears it. */
    failDirectory: (failure: DirectoryFailure | null): Promise<void> => store.setDirectoryFailure(failure),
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
