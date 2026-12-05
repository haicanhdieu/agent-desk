import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PluginDeps } from '@agentdesk/plugin-sdk';
import { fakeBoardProvider, fakeProvider } from '../src/index';

async function deps(): Promise<PluginDeps> {
  return {
    config: { FAKE_STATE_DIR: await mkdtemp(join(tmpdir(), 'fake-identity-')) },
    fetch: () => Promise.reject(new Error('no network in tests')),
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
}

describe.each([
  ['fake', fakeProvider],
  ['fake-board', fakeBoardProvider],
])('%s identity', (id, pkg) => {
  it('startLink goes to the dev authorize page for this provider', async () => {
    const { identity } = pkg.create(await deps());
    const { url } = await identity!.startLink({ state: 's-1', redirectUri: 'https://desk.test/cb' });
    const u = new URL(url);
    expect(`${u.origin}${u.pathname}`).toBe('https://desk.test/dev/fake/authorize');
    expect(u.searchParams.get('kind')).toBe('link');
    expect(u.searchParams.get('provider')).toBe(id);
    expect(u.searchParams.get('state')).toBe('s-1');
  });

  it('identity hands out distinct accounts by number for one person', async () => {
    const { identity } = pkg.create(await deps());
    const one = await identity!.completeLink({ params: { account: '1' }, redirectUri: 'https://desk.test/cb' });
    const two = await identity!.completeLink({ params: { account: '2' }, redirectUri: 'https://desk.test/cb' });
    expect(one).toEqual({ externalId: `${id}-acct-1`, login: 'e2e-1' });
    expect(two).toEqual({ externalId: `${id}-acct-2`, login: 'e2e-2' });
  });

  it('a missing account number is account 1 and a bad one is unavailable', async () => {
    const { identity } = pkg.create(await deps());
    expect(await identity!.completeLink({ params: {}, redirectUri: 'https://desk.test/cb' })).toMatchObject({
      login: 'e2e-1',
    });
    await expect(
      identity!.completeLink({ params: { account: '../x' }, redirectUri: 'https://desk.test/cb' }),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });
});
