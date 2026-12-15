import type { PluginDeps } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { AgentModelsError, opencodeAgent } from '../src';

/** Deps whose fetch records each call and answers 200 with `json`. No network. */
function recorder(res: { status: number; json: unknown }): {
  deps: PluginDeps;
  calls: string[];
  seen: Record<string, string>[];
} {
  const calls: string[] = [];
  const seen: Record<string, string>[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    calls.push(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    seen.push(Object.fromEntries(new Headers(init?.headers).entries()));
    return Promise.resolve(new Response(JSON.stringify(res.json), { status: res.status }));
  };
  const deps: PluginDeps = {
    config: {},
    fetch: fetchImpl,
    now: () => new Date(0),
    publicOrigin: 'https://desk.example.com',
    log: { warn: () => undefined },
  };
  return { deps, calls, seen };
}

const KEY = { type: 'api_key', value: 'sk-secret-key-123' } as const;

// Private and link-local hosts are refused by the host's guarded fetch, not by the plugin.
const BAD_ADDRESSES: [string, string][] = [
  ['http://', 'http://gw.example.com/v1'],
  ['file:', 'file:///etc/passwd'],
  ['javascript:', 'javascript:alert(1)'],
  ['localhost', 'https://localhost/v1'],
  ['embedded credentials', 'https://user:pass@gw.example.com/v1'],
  ['a query', 'https://gw.example.com/v1?x=1'],
  ['over 2048 characters', `https://gw.example.com/${'a'.repeat(2100)}`],
];

describe('opencode agent plugin address rules', () => {
  it.each(BAD_ADDRESSES)('refuses %s without any http call', async (_n, url) => {
    const { deps, calls } = recorder({ status: 200, json: { data: [{ id: 'm' }] } });
    const rt = opencodeAgent.create(deps);
    const err = await rt.listModels({ credential: KEY, baseUrl: url }).catch((e: unknown) => e);
    expect((err as AgentModelsError).kind).toBe('unreachable');
    expect(await rt.checkConnection({ credential: KEY, baseUrl: url })).toBe('unreachable');
    expect(calls).toHaveLength(0);
  });

  it('keeps the base path and strips a trailing slash before /models', async () => {
    const { deps, calls } = recorder({ status: 200, json: { data: [{ id: 'm' }] } });
    await opencodeAgent.create(deps).listModels({ credential: KEY, baseUrl: 'https://gw.example.com/v1/' });
    expect(calls).toEqual(['https://gw.example.com/v1/models']);
  });

  it('two agents with different endpoints and keys never cross', async () => {
    const a = recorder({ status: 200, json: { data: [{ id: 'model-a' }] } });
    const b = recorder({ status: 200, json: { data: [{ id: 'model-b' }] } });
    const [ma, mb] = await Promise.all([
      opencodeAgent
        .create(a.deps)
        .listModels({ credential: { type: 'api_key', value: 'key-a-aaaa' }, baseUrl: 'https://a.example.com/v1' }),
      opencodeAgent
        .create(b.deps)
        .listModels({ credential: { type: 'api_key', value: 'key-b-bbbb' }, baseUrl: 'https://b.example.com/v1' }),
    ]);
    expect(ma.map((m) => m.id)).toEqual(['model-a']);
    expect(mb.map((m) => m.id)).toEqual(['model-b']);
    expect(a.calls).toEqual(['https://a.example.com/v1/models']);
    expect(a.seen[0]).toMatchObject({ authorization: 'Bearer key-a-aaaa' });
    expect(b.seen[0]).toMatchObject({ authorization: 'Bearer key-b-bbbb' });
  });
});
