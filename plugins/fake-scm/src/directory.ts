import { PluginError, type DirectoryPart, type ProviderUser } from '@agentdesk/plugin-sdk';
import type { FakeStore, Member } from './store';

function toProviderUser(m: Member): ProviderUser {
  return { providerUserId: m.providerUserId, login: m.login, displayName: m.displayName };
}

/**
 * Directory of a fake provider: the store's member list. Only people (`kind: 'user'`) are listed or looked up; bots,
 * apps and ghosts are never mappable. The dev switch `setDirectoryFailure` makes every call fail.
 */
export function createDirectoryPart(store: FakeStore): DirectoryPart {
  async function people(): Promise<Member[]> {
    const failure = await store.directoryFailure();
    if (failure) throw new PluginError(failure);
    return (await store.listMembers()).filter((m) => m.kind === 'user');
  }

  return {
    async listUsers(_ctx, { search, limit }) {
      const needle = search?.trim().toLowerCase();
      return (await people())
        .filter(
          (m) => !needle || m.login.toLowerCase().includes(needle) || m.displayName.toLowerCase().includes(needle),
        )
        .slice(0, Math.max(limit, 0))
        .map(toProviderUser);
    },

    async lookupUser(_ctx, { ref }) {
      const found = (await people()).find((m) => m.providerUserId === ref || m.login === ref);
      return found ? toProviderUser(found) : null;
    },
  };
}
