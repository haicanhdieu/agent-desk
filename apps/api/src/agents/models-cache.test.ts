import { describe, expect, it } from 'vitest';
import type { AgentModelsDto } from '@agentdesk/contracts';
import type { Clock } from '@agentdesk/core';
import { ModelsCache, modelsCacheKey } from './models-cache';

const live = (id: string): AgentModelsDto => ({ source: 'live', reason: null, models: [{ id, label: id }] });

function setup(ttlMs = 60_000, maxEntries = 100) {
  let at = 1_000_000;
  const clock: Clock = { now: () => new Date(at) };
  return { cache: new ModelsCache(clock, ttlMs, maxEntries), advance: (ms: number) => (at += ms) };
}

const keyOf = (orgId: string, agentId: string, stamp = 's1', baseUrl: string | null = null) =>
  modelsCacheKey({ orgId, agentId, credentialUpdatedAt: new Date(stamp === 's1' ? 1 : 2), baseUrl });

describe('ModelsCache', () => {
  it('serves a second read within the TTL without calling the provider', async () => {
    const { cache } = setup();
    let calls = 0;
    const load = () => Promise.resolve((calls++, live('m1')));
    await cache.get(keyOf('org-a', 'agent-1'), load);
    const second = await cache.get(keyOf('org-a', 'agent-1'), load);
    expect(calls).toBe(1);
    expect(second).toEqual(live('m1'));
  });

  it('makes its own provider call for another org', async () => {
    const { cache } = setup();
    let calls = 0;
    const load = () => Promise.resolve(live(`m${++calls}`));
    await cache.get(keyOf('org-a', 'agent-1'), load);
    const other = await cache.get(keyOf('org-b', 'agent-1'), load);
    expect(calls).toBe(2);
    expect(other).toEqual(live('m2'));
  });

  it('calls the provider again after a credential or address change and after the TTL', async () => {
    const { cache, advance } = setup(1000);
    let calls = 0;
    const load = () => Promise.resolve(live(`m${++calls}`));
    await cache.get(keyOf('org-a', 'agent-1'), load);
    await cache.get(keyOf('org-a', 'agent-1', 's2'), load);
    await cache.get(keyOf('org-a', 'agent-1', 's1', 'https://x.example.com'), load);
    expect(calls).toBe(3);
    advance(1001);
    await cache.get(keyOf('org-a', 'agent-1'), load);
    expect(calls).toBe(4);
  });

  it('does not keep a fallback answer', async () => {
    const { cache } = setup();
    let calls = 0;
    const load = () =>
      Promise.resolve((calls++, { source: 'builtin', reason: 'unreachable', models: [] }) as AgentModelsDto);
    await cache.get(keyOf('org-a', 'agent-1'), load);
    await cache.get(keyOf('org-a', 'agent-1'), load);
    expect(calls).toBe(2);
  });

  it('holds at most maxEntries answers', async () => {
    const { cache } = setup(60_000, 2);
    let calls = 0;
    const load = () => Promise.resolve(live(`m${++calls}`));
    for (const a of ['1', '2', '3']) await cache.get(keyOf('org-a', a), load);
    await cache.get(keyOf('org-a', '1'), load);
    expect(calls).toBe(4);
  });
});
