import { readFileSync } from 'node:fs';
import type { IdentityPart, PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { trelloProvider } from '../src/index';

const me = JSON.parse(readFileSync(new URL('./fixtures/members.me.json', import.meta.url), 'utf8')) as unknown;

function identityOf(config: Record<string, unknown> = { TRELLO_API_KEY: 'deploy-key' }): IdentityPart {
  const t = recordedTransport([
    { method: 'GET', url: /^https:\/\/api\.trello\.com\/1\/members\/me\?/, status: 200, body: me },
  ]);
  const deps: PluginDeps = {
    config,
    fetch: t.fetch,
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  const part = trelloProvider.create(deps).identity;
  if (!part) throw new Error('trello has no identity part');
  return part;
}

describe('identity', () => {
  it('startLink asks only for read access', async () => {
    const { url } = await identityOf().startLink({ state: 'st-2', redirectUri: 'https://desk.test/link' });
    const u = new URL(url);
    expect(u.searchParams.get('scope')).toBe('read');
    expect(u.searchParams.get('expiration')).toBe('1hour');
    expect(new URL(u.searchParams.get('return_url') ?? '').searchParams.get('state')).toBe('st-2');
  });

  it('completeLink returns id and username', async () => {
    await expect(
      identityOf().completeLink({ params: { token: `ATTA${'b'.repeat(64)}` }, redirectUri: 'https://desk.test/link' }),
    ).resolves.toEqual({ externalId: '5e1a2b3c4d5e6f7a8b9c0001', login: 'jdoe' });
  });

  it('completeLink without a token is reauth', async () => {
    await expect(identityOf().completeLink({ params: {}, redirectUri: 'https://x' })).rejects.toMatchObject({
      code: 'reauth',
    });
  });
});
