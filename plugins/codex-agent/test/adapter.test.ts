import type { PluginDeps } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { AgentModelsError, codexAgent } from '../src';

const KEY = { type: 'api_key', value: 'sk-secret-key-123' } as const;
const AUTH = { type: 'auth_json', value: '{"auth_mode":"chatgpt"}' } as const;

const BUILTIN = [
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
  { id: 'gpt-6-sol', label: 'GPT-6 Sol' },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
  { id: 'gpt-5.5', label: 'GPT-5.5 (API key only)' },
];

type Reply = { status: number; json: unknown } | Error;

function recorder(res: Reply): { deps: PluginDeps; calls: string[]; seen: Record<string, string>[] } {
  const calls: string[] = [];
  const seen: Record<string, string>[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    calls.push(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    seen.push(Object.fromEntries(new Headers(init?.headers).entries()));
    if (res instanceof Error) return Promise.reject(res);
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

const OK_BODY = { data: [{ id: 'gpt-6-sol' }, { id: 'o4-mini' }] };

describe('codex agent plugin', () => {
  it('is the codex agent with the built-in model names and effort levels', () => {
    expect(codexAgent.manifest.id).toBe('codex');
    expect(codexAgent.manifest.capabilities.builtinModels).toEqual(BUILTIN);
    expect(codexAgent.manifest.capabilities.effortLevels).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(codexAgent.manifest.capabilities.credentialTypes.map((c) => c.type)).toEqual(['auth_json', 'api_key']);
    expect(codexAgent.manifest.capabilities.baseUrl).toBeNull();
  });

  it('names CODEX_API_KEY for an API key and no env for auth_json', () => {
    const a = codexAgent.create(recorder({ status: 200, json: {} }).deps);
    expect(a.credentialEnv('api_key')).toBe('CODEX_API_KEY');
    expect(a.credentialEnv('auth_json')).toBeNull();
  });

  it('podAccess is wired and the credential proxy is gone', () => {
    const a = codexAgent.create(recorder({ status: 200, json: {} }).deps);
    expect('credentialProxy' in a).toBe(false);
    expect(
      a.podAccess?.({ credential: { type: 'api_key', value: 'sk-proj-0123456789' }, baseUrl: null })?.routes[0]?.hosts,
    ).toEqual(['api.openai.com']);
    expect(a.podAccess?.({ credential: { type: 'auth_json', value: '{}' }, baseUrl: null })).toBeNull();
  });

  it('launchEnv is AGENT=codex plus AGENT_MODEL, and never an address variable', () => {
    const a = codexAgent.create(recorder({ status: 200, json: {} }).deps);
    expect(
      a.launchEnv({ model: 'gpt-6-sol', baseUrl: 'https://gw.example.com/v1', credentialType: 'api_key' }),
    ).toEqual([
      { name: 'AGENT', value: 'codex' },
      { name: 'AGENTDESK_CODEX_HTTP', value: '1' },
      { name: 'AGENT_MODEL', value: 'gpt-6-sol' },
    ]);
    // A sign-in file talks to another host, over the CLI's own provider.
    expect(a.launchEnv({ model: '', baseUrl: null, credentialType: 'auth_json' })).toEqual([
      { name: 'AGENT', value: 'codex' },
    ]);
    expect(a.launchEnv({ model: '', baseUrl: null, credentialType: null })).toEqual([
      { name: 'AGENT', value: 'codex' },
    ]);
  });

  it('launchEnv adds AGENT_EFFORT only when an effort is set', () => {
    const a = codexAgent.create(recorder({ status: 200, json: {} }).deps);
    expect(a.launchEnv({ model: 'm', baseUrl: null, credentialType: null, effort: 'medium' })).toEqual([
      { name: 'AGENT', value: 'codex' },
      { name: 'AGENT_MODEL', value: 'm' },
      { name: 'AGENT_EFFORT', value: 'medium' },
    ]);
    expect(a.launchEnv({ model: 'm', baseUrl: null, credentialType: null, effort: null }).map((e) => e.name)).toEqual([
      'AGENT',
      'AGENT_MODEL',
    ]);
  });

  it('lists the ids of GET https://api.openai.com/v1/models with a Bearer key, ignoring any address', async () => {
    const r = recorder({ status: 200, json: OK_BODY });
    const models = await codexAgent
      .create(r.deps)
      .listModels({ credential: KEY, baseUrl: 'https://other.example.com' });
    expect(r.calls).toEqual(['https://api.openai.com/v1/models']);
    expect(r.seen[0]?.authorization).toBe(`Bearer ${KEY.value}`);
    expect(models).toEqual([
      { id: 'gpt-6-sol', label: 'gpt-6-sol' },
      { id: 'o4-mini', label: 'o4-mini' },
    ]);
  });

  it('drops hostile model names and duplicates', async () => {
    const r = recorder({
      status: 200,
      json: {
        data: [{ id: 'gpt-x' }, { id: 'a b' }, { id: '"; rm -rf /' }, { id: 'gpt-x' }, { id: 'x\ny' }, { id: 7 }],
      },
    });
    const models = await codexAgent.create(r.deps).listModels({ credential: KEY, baseUrl: null });
    expect(models.map((m) => m.id)).toEqual(['gpt-x']);
  });

  it('returns the built-in names for auth_json, with zero calls', async () => {
    const r = recorder({ status: 200, json: {} });
    expect(await codexAgent.create(r.deps).listModels({ credential: AUTH, baseUrl: null })).toEqual(BUILTIN);
    expect(r.calls).toHaveLength(0);
  });

  const failures: [string, Reply, string][] = [
    ['401', { status: 401, json: { error: { message: 'Incorrect API key' } } }, 'rejected'],
    ['403', { status: 403, json: {} }, 'rejected'],
    ['network error', new Error('down sk-secret-key-123'), 'unreachable'],
    ['odd body', { status: 200, json: { models: 'nope' } }, 'invalid'],
    ['500', { status: 500, json: {} }, 'invalid'],
  ];
  it.each(failures)('listModels maps %s to %s, leaking nothing', async (_n, res, kind) => {
    const a = codexAgent.create(recorder(res).deps);
    const err = await a.listModels({ credential: KEY, baseUrl: null }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentModelsError);
    expect((err as AgentModelsError).kind).toBe(kind);
    expect(JSON.stringify(err) + String(err)).not.toContain(KEY.value);
  });

  it('listModels reads a body that is not JSON as invalid', async () => {
    const deps = recorder({ status: 200, json: {} }).deps;
    const a = codexAgent.create({ ...deps, fetch: () => Promise.resolve(new Response('<html>', { status: 200 })) });
    const err = await a.listModels({ credential: KEY, baseUrl: null }).catch((e: unknown) => e);
    expect((err as AgentModelsError).kind).toBe('invalid');
  });

  it('checkConnection is ok for a list and maps the failures', async () => {
    expect(
      await codexAgent
        .create(recorder({ status: 200, json: OK_BODY }).deps)
        .checkConnection({ credential: KEY, baseUrl: null }),
    ).toBe('ok');
    for (const [, res, kind] of failures) {
      const a = codexAgent.create(recorder(res).deps);
      expect(await a.checkConnection({ credential: KEY, baseUrl: null })).toBe(kind);
    }
  });

  it('checkConnection is unsupported with zero calls for auth_json and for no credential', async () => {
    const r = recorder({ status: 200, json: { data: [] } });
    const a = codexAgent.create(r.deps);
    expect(await a.checkConnection({ credential: AUTH, baseUrl: null })).toBe('unsupported');
    expect(await a.checkConnection({ credential: null, baseUrl: null })).toBe('unsupported');
    expect(r.calls).toHaveLength(0);
  });
});
