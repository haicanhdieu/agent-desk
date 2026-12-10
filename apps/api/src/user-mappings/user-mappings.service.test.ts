import type { Db } from '@agentdesk/db';
import type { PluginHost } from '@agentdesk/core';
import { describe, expect, it, vi } from 'vitest';
import { UserMappingsService } from './user-mappings.service';

/** What the bound directory receives; the api does not depend on the plugin SDK, so the shape is spelled out. */
interface ListInput {
  scope: string;
  search?: string;
  limit: number;
}

describe('UserMappingsService.providerUsers', () => {
  it('asks the directory for the whole connection, not for the connecting account id as a scope', async () => {
    const listUsers = vi.fn<(input: ListInput) => Promise<never[]>>();
    listUsers.mockResolvedValue([]);
    const directory = { listUsers, lookupUser: vi.fn() };
    // Only `load` is reached by providerUsers; the rest of the host and the db are not used on this path.
    const host = {
      load: () => Promise.resolve({ row: { externalId: 'connecting-member-id' }, directory: () => directory }),
    } as unknown as PluginHost;
    const service = new UserMappingsService({} as unknown as Db, host);
    // the owner check reads the database; it has its own integration tests
    const owner = vi.spyOn(service, 'requireConnection').mockResolvedValue();

    await service.providerUsers('org-1', 'project-1', 'conn-1', ' jane ');

    expect(owner).toHaveBeenCalledWith('org-1', 'project-1', 'conn-1');

    expect(listUsers).toHaveBeenCalledWith(expect.objectContaining({ scope: '', search: 'jane' }));
  });
});
