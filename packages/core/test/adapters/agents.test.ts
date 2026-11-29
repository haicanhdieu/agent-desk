import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MockAgent } from 'undici';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_KIND_CAPABILITIES, AgentKind, AgentModelId } from '@agentdesk/contracts';
import { AgentModelsError, agentAdapterFor, pricingProviders, type AgentAdapter, type AgentHttpGet } from '../../src';
import { LIST_TIMEOUT_MS } from '../../src/adapters/agents/claude';
import { guardedGetJson } from '../../src/net/guarded-http';

const GW = 'https://gw.example.com';
const KEY = { type: 'api_key', value: 'sk-secret-key-123' } as const;
const OAUTH = { type: 'oauth_token', value: 'oauth-secret-456' } as const;

describe('claude agent adapter', () => {
  const agents: MockAgent[] = [];
  function setup(): { mock: MockAgent; adapter: AgentAdapter } {
    const mock = new MockAgent();
    mock.disableNetConnect();
    agents.push(mock);
    const adapter = agentAdapterFor('claude', {
      http: (u, h) => guardedGetJson(u, { headers: h, dispatcher: mock }),
    });
    return { mock, adapter };
  }
  afterEach(async () => {
    await Promise.all(agents.splice(0).map((a) => a.close()));
  });

  const json = { headers: { 'content-type': 'application/json' } };

  it('sends x-api-key and anthropic-version for an API key', async () => {
    const { mock, adapter } = setup();
    let seen: Record<string, unknown> = {};
    mock
      .get(GW)
      .intercept({ path: '/v1/models?limit=1000', method: 'GET' })
      .reply(
        200,
        (opts) => {
          seen = { ...Object.fromEntries(Object.entries(opts.headers ?? {})) };
          return { data: [{ id: 'm-1' }] };
        },
        json,
      );
    await adapter.listModels({ credential: KEY, baseUrl: GW });
    expect(seen['x-api-key']).toBe(KEY.value);
    expect(seen['anthropic-version']).toBe('2023-06-01');
    expect(seen['authorization']).toBeUndefined();
  });

  it('sends a Bearer token and the oauth beta header for an OAuth token, and no x-api-key', async () => {
    const { mock, adapter } = setup();
    let seen: Record<string, unknown> = {};
    mock
      .get(GW)
      .intercept({ path: '/v1/models?limit=1000', method: 'GET' })
      .reply(
        200,
        (opts) => {
          seen = { ...Object.fromEntries(Object.entries(opts.headers ?? {})) };
          return { data: [{ id: 'm-1' }] };
        },
        json,
      );
    await adapter.listModels({ credential: OAUTH, baseUrl: GW });
    expect(seen['authorization']).toBe(`Bearer ${OAUTH.value}`);
    expect(seen['anthropic-beta']).toBe('oauth-2025-04-20');
    expect(seen['anthropic-version']).toBe('2023-06-01');
    expect(seen['x-api-key']).toBeUndefined();
  });

  it('lists in the provider order, labels with display_name, and drops duplicates', async () => {
    const { mock, adapter } = setup();
    mock
      .get(GW)
      .intercept({ path: '/v1/models?limit=1000', method: 'GET' })
      .reply(
        200,
        { data: [{ id: 'm-5', display_name: 'Model Five' }, { id: 'm-1' }, { id: 'm-5' }, { id: 'm-4' }] },
        json,
      );
    const models = await adapter.listModels({ credential: KEY, baseUrl: GW });
    expect(models.map((m) => m.id)).toEqual(['m-5', 'm-1', 'm-4']);
    expect(models.map((m) => m.label)).toEqual(['Model Five', 'm-1', 'm-4']);
  });

  it('follows has_more and last_id for at most five pages', async () => {
    const { mock, adapter } = setup();
    const pool = mock.get(GW);
    const paths: string[] = [];
    for (let i = 1; i <= 6; i++) {
      pool
        .intercept({
          path: i === 1 ? '/v1/models?limit=1000' : `/v1/models?limit=1000&after_id=p${i - 1}`,
          method: 'GET',
        })
        .reply(
          200,
          (opts) => {
            paths.push(opts.path);
            return { data: [{ id: `p${i}` }], has_more: true, last_id: `p${i}` };
          },
          json,
        );
    }
    const models = await adapter.listModels({ credential: KEY, baseUrl: GW });
    expect(paths).toHaveLength(5);
    expect(paths[0]).toBe('/v1/models?limit=1000');
    expect(paths[1]).toBe('/v1/models?limit=1000&after_id=p1');
    expect(models.map((m) => m.id)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
  });

  it('accepts the OpenAI-style gateway body { data: [{ id }] }', async () => {
    const { mock, adapter } = setup();
    mock
      .get(GW)
      .intercept({ path: '/v1/models?limit=1000', method: 'GET' })
      .reply(200, { object: 'list', data: [{ id: 'gpt-x', object: 'model' }] }, json);
    expect(await adapter.listModels({ credential: KEY, baseUrl: GW })).toEqual([{ id: 'gpt-x', label: 'gpt-x' }]);
  });

  it('appends to the address path: https://gw.example.com/anthropic/ → /anthropic/v1/models', async () => {
    const { mock, adapter } = setup();
    mock
      .get(GW)
      .intercept({ path: '/anthropic/v1/models?limit=1000', method: 'GET' })
      .reply(200, { data: [{ id: 'm-1' }] }, json);
    const models = await adapter.listModels({ credential: KEY, baseUrl: `${GW}/anthropic/` });
    expect(models.map((m) => m.id)).toEqual(['m-1']);
  });

  it('strips several trailing slashes from the address path', async () => {
    const { mock, adapter } = setup();
    mock
      .get(GW)
      .intercept({ path: '/a/b/v1/models?limit=1000', method: 'GET' })
      .reply(200, { data: [{ id: 'm-1' }] }, json);
    await adapter.listModels({ credential: KEY, baseUrl: `${GW}/a/b///` });
  });

  it('with no address calls https://api.anthropic.com/v1/models?limit=1000', async () => {
    const { mock, adapter } = setup();
    mock
      .get('https://api.anthropic.com')
      .intercept({ path: '/v1/models?limit=1000', method: 'GET' })
      .reply(200, { data: [{ id: 'm-1' }] }, json);
    const models = await adapter.listModels({ credential: KEY, baseUrl: null });
    expect(models.map((m) => m.id)).toEqual(['m-1']);
  });

  it('keeps the trimmed id, so a padded id and its plain twin are one model', async () => {
    const { mock, adapter } = setup();
    mock
      .get(GW)
      .intercept({ path: '/v1/models?limit=1000', method: 'GET' })
      .reply(200, { data: [{ id: ' m-1' }, { id: 'm-1' }, { id: 'm-2 ', display_name: 'Two' }] }, json);
    expect(await adapter.listModels({ credential: KEY, baseUrl: GW })).toEqual([
      { id: 'm-1', label: 'm-1' },
      { id: 'm-2', label: 'Two' },
    ]);
  });

  it('drops ids that are not valid model ids', async () => {
    const { mock, adapter } = setup();
    mock
      .get(GW)
      .intercept({ path: '/v1/models?limit=1000', method: 'GET' })
      .reply(200, { data: [{ id: 'bad id' }, { id: 'good-1' }] }, json);
    const models = await adapter.listModels({ credential: KEY, baseUrl: GW });
    expect(models.map((m) => m.id)).toEqual(['good-1']);
  });

  describe('errors', () => {
    async function failure(run: () => Promise<unknown>): Promise<AgentModelsError> {
      try {
        await run();
      } catch (e) {
        if (e instanceof AgentModelsError) return e;
        throw e;
      }
      throw new Error('expected an AgentModelsError');
    }
    const BODY = 'upstream-body-leak-789';

    const cases: { name: string; kind: string; reply: (m: MockAgent) => void; baseUrl?: string }[] = [
      {
        name: '401',
        kind: 'rejected',
        reply: (m) => m.get(GW).intercept({ path: /.*/, method: 'GET' }).reply(401, { error: BODY }, json),
      },
      {
        name: '403',
        kind: 'rejected',
        reply: (m) => m.get(GW).intercept({ path: /.*/, method: 'GET' }).reply(403, { error: BODY }, json),
      },
      {
        name: '401 with a non-JSON body',
        kind: 'rejected',
        reply: (m) => m.get(GW).intercept({ path: /.*/, method: 'GET' }).reply(401, `<html>${BODY}</html>`),
      },
      {
        name: '403 with an empty body',
        kind: 'rejected',
        reply: (m) => m.get(GW).intercept({ path: /.*/, method: 'GET' }).reply(403, ''),
      },
      {
        name: '502 with a non-JSON body',
        kind: 'invalid',
        reply: (m) => m.get(GW).intercept({ path: /.*/, method: 'GET' }).reply(502, `<html>${BODY}</html>`),
      },
      {
        name: '404',
        kind: 'invalid',
        reply: (m) => m.get(GW).intercept({ path: /.*/, method: 'GET' }).reply(404, { error: BODY }, json),
      },
      {
        name: 'a body with the wrong shape',
        kind: 'invalid',
        reply: (m) => m.get(GW).intercept({ path: /.*/, method: 'GET' }).reply(200, { foo: BODY }, json),
      },
      {
        name: 'a 302',
        kind: 'unreachable',
        reply: (m) =>
          m
            .get(GW)
            .intercept({ path: /.*/, method: 'GET' })
            .reply(302, BODY, { headers: { location: 'https://evil.example.com/' } }),
      },
      {
        name: 'a network error',
        kind: 'unreachable',
        reply: (m) => m.get(GW).intercept({ path: /.*/, method: 'GET' }).replyWithError(new Error(BODY)),
      },
      { name: 'a blocked address', kind: 'unreachable', reply: () => undefined, baseUrl: 'https://10.0.0.1' },
    ];
    for (const c of cases) {
      it(`${c.name} → ${c.kind}, leaking nothing`, async () => {
        const { mock, adapter } = setup();
        c.reply(mock);
        const err = await failure(() => adapter.listModels({ credential: KEY, baseUrl: c.baseUrl ?? GW }));
        expect(err.kind).toBe(c.kind);
        expect(err.message).toBe(`agent models: ${c.kind}`);
        const text = `${String(err)} ${JSON.stringify(err)} ${String(err.cause ?? '')}`;
        expect(text).not.toContain(KEY.value);
        expect(text).not.toContain(BODY);
      });
    }
  });

  it('a slow provider times out as unreachable, leaking nothing', async () => {
    const mock = new MockAgent();
    mock.disableNetConnect();
    agents.push(mock);
    mock.get(GW).intercept({ path: /.*/, method: 'GET' }).reply(200, { data: [] }, json).delay(500);
    const adapter = agentAdapterFor('claude', {
      http: (u, h, o) => guardedGetJson(u, { headers: h, dispatcher: mock, ...(o ? { timeoutMs: 50 } : {}) }),
    });
    const err = await adapter.listModels({ credential: KEY, baseUrl: GW }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentModelsError);
    expect(String(err)).toBe('AgentModelsError: agent models: unreachable');
  });

  describe('total deadline', () => {
    afterEach(() => vi.restoreAllMocks());
    const page = (i: number) => ({ status: 200, json: { data: [{ id: `p${i}` }], has_more: true, last_id: `p${i}` } });

    it('gives each page only the time left of one overall budget', async () => {
      let now = 1_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      const budgets: number[] = [];
      const adapter = agentAdapterFor('claude', {
        http: async (_u, _h, o) => {
          budgets.push(o?.timeoutMs ?? -1);
          now += 1000;
          return page(budgets.length);
        },
      });
      await adapter.listModels({ credential: KEY, baseUrl: GW });
      expect(budgets).toEqual([
        LIST_TIMEOUT_MS,
        LIST_TIMEOUT_MS - 1000,
        LIST_TIMEOUT_MS - 2000,
        LIST_TIMEOUT_MS - 3000,
        LIST_TIMEOUT_MS - 4000,
      ]);
    });

    it('stops with unreachable once the budget is spent, without another request', async () => {
      let now = 1_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      let calls = 0;
      const adapter = agentAdapterFor('claude', {
        http: async () => {
          calls += 1;
          now += LIST_TIMEOUT_MS;
          return page(calls);
        },
      });
      const err = await adapter.listModels({ credential: KEY, baseUrl: GW }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AgentModelsError);
      expect(calls).toBe(1);
    });
  });

  it('credentialEnv names the runner env per type', () => {
    const a = agentAdapterFor('claude');
    expect(a.credentialEnv('oauth_token')).toBe('CLAUDE_CODE_OAUTH_TOKEN');
    expect(a.credentialEnv('api_key')).toBe('ANTHROPIC_API_KEY');
  });

  it('launchEnv sets the agent, model and address in order', () => {
    const a = agentAdapterFor('claude');
    expect(a.launchEnv({ model: 'sonnet[1m]', baseUrl: 'https://gw.example.com/a', credentialType: null })).toEqual([
      { name: 'AGENT', value: 'claude' },
      { name: 'AGENT_MODEL', value: 'sonnet[1m]' },
      { name: 'ANTHROPIC_MODEL', value: 'sonnet[1m]' },
      { name: 'ANTHROPIC_BASE_URL', value: 'https://gw.example.com/a' },
    ]);
  });

  it('launchEnv leaves out the address when there is none', () => {
    const names = agentAdapterFor('claude')
      .launchEnv({ model: 'opus', baseUrl: null, credentialType: null })
      .map((e) => e.name);
    expect(names).toEqual(['AGENT', 'AGENT_MODEL', 'ANTHROPIC_MODEL']);
  });

  it('launchEnv leaves out the model entries when the model is empty', () => {
    expect(agentAdapterFor('claude').launchEnv({ model: '', baseUrl: null, credentialType: null })).toEqual([
      { name: 'AGENT', value: 'claude' },
    ]);
  });

  it('launchEnv adds AGENT_EFFORT only when an effort is set', () => {
    const a = agentAdapterFor('claude');
    expect(a.launchEnv({ model: '', baseUrl: null, credentialType: null, effort: 'high' })).toEqual([
      { name: 'AGENT', value: 'claude' },
      { name: 'AGENT_EFFORT', value: 'high' },
    ]);
    expect(a.launchEnv({ model: '', baseUrl: null, credentialType: null, effort: null }).map((e) => e.name)).toEqual([
      'AGENT',
    ]);
  });

  it('builtinModels are opus, sonnet and haiku', () => {
    expect(agentAdapterFor('claude').builtinModels).toEqual([
      { id: 'opus', label: 'opus' },
      { id: 'sonnet', label: 'sonnet' },
      { id: 'haiku', label: 'haiku' },
    ]);
  });
});

describe('agent pricing', () => {
  it('names the claude price provider and carries no rates', () => {
    const adapter = agentAdapterFor('claude');
    expect(adapter.pricing).toEqual({ provider: 'anthropic' });
    const json = JSON.stringify(adapter);
    for (const word of ['price', 'cost', 'PerMTok']) expect(json).not.toContain(word);
  });

  it('lists the distinct price providers', () => {
    expect(pricingProviders()).toEqual(['anthropic']);
  });

  it('has exactly three kinds and no antigravity adapter or fixture directory', () => {
    expect([...AgentKind.options].sort()).toEqual(['claude', 'codex', 'opencode']);
    expect(() => agentAdapterFor('antigravity' as AgentKind)).toThrow('unknown agent kind');
    expect(existsSync(fileURLToPath(new URL('../fixtures/agents/antigravity', import.meta.url)))).toBe(false);
  });
});

const registeredKinds: readonly AgentKind[] = AgentKind.options;

describe.each(registeredKinds)('shared adapter suite: %s', (kind) => {
  const adapter = (http?: AgentHttpGet): AgentAdapter => agentAdapterFor(kind, { http });
  const types = AGENT_KIND_CAPABILITIES[kind].credentialTypes.map((t) => t.type);
  // The first type every kind can check and list live (codex and opencode sign-in files cannot).
  const firstType = types.includes('api_key') ? 'api_key' : (types[0] ?? 'api_key');
  const address = 'https://llm.example.com/v1';

  it('has a capability row and a registry adapter of its own kind', () => {
    expect(AGENT_KIND_CAPABILITIES[kind]).toBeDefined();
    expect(adapter().kind).toBe(kind);
  });

  it('names a distinct non-empty credential env per listed type, or null for a file-delivered one', () => {
    const names = types.map((t) => adapter().credentialEnv(t));
    for (const n of names) if (n !== null) expect(n.length).toBeGreaterThan(0);
    const named = names.filter((n): n is string => n !== null);
    expect(new Set(named).size).toBe(named.length);
  });

  it('starts launchEnv with the AGENT entry', () => {
    const env = adapter().launchEnv({ model: '', baseUrl: null, credentialType: null });
    expect(env[0]).toEqual({ name: 'AGENT', value: kind });
  });

  it('serves the same standard models as the contracts capability row', () => {
    expect(AGENT_KIND_CAPABILITIES[kind].builtinModels).toEqual(adapter().builtinModels);
  });

  it('has non-empty built-in models with valid ids', () => {
    const models = adapter().builtinModels;
    expect(models.length).toBeGreaterThan(0);
    for (const m of models) expect(AgentModelId.safeParse(m.id).success).toBe(true);
  });

  it('listModels errors carry only the kind', async () => {
    const a = adapter(() => Promise.reject(new Error('boom sk-secret-key-123')));
    const err = await a
      .listModels({ credential: { type: firstType, value: 'sk-secret-key-123' }, baseUrl: address })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentModelsError);
    expect((err as Error).message).toBe('agent models: unreachable');
  });

  it('checkConnection maps each error kind without echoing the credential', async () => {
    const secret = 'sk-secret-key-123';
    const cases: [number | Error, string][] = [
      [401, 'rejected'],
      [403, 'rejected'],
      [500, 'invalid'],
      [new Error(`down ${secret}`), 'unreachable'],
    ];
    for (const [res, want] of cases) {
      const a = adapter(() =>
        res instanceof Error ? Promise.reject(res) : Promise.resolve({ status: res, json: {} }),
      );
      const got = await a.checkConnection({ credential: { type: firstType, value: secret }, baseUrl: address });
      expect(got).toBe(want);
      expect(JSON.stringify(got)).not.toContain(secret);
    }
  });
});

describe('claude checkConnection', () => {
  const input = { credential: { type: 'api_key', value: 'sk-secret-key-123' }, baseUrl: null } as const;
  const withHttp = (http: AgentHttpGet): AgentAdapter => agentAdapterFor('claude', { http });

  it('returns ok for a list, even an empty one', async () => {
    const a = withHttp(() => Promise.resolve({ status: 200, json: { data: [] } }));
    expect(await a.checkConnection(input)).toBe('ok');
  });

  it('returns rejected on 401', async () => {
    expect(await withHttp(() => Promise.resolve({ status: 401, json: {} })).checkConnection(input)).toBe('rejected');
  });

  it('returns unreachable on a transport error', async () => {
    expect(await withHttp(() => Promise.reject(new Error('x'))).checkConnection(input)).toBe('unreachable');
  });

  it('returns invalid on an odd body', async () => {
    const a = withHttp(() => Promise.resolve({ status: 200, json: { nope: 1 } }));
    expect(await a.checkConnection(input)).toBe('invalid');
  });

  it('returns unreachable, not a thrown error, for an address that is not a URL', async () => {
    const a = withHttp(() => Promise.resolve({ status: 200, json: { data: [] } }));
    const res = await a.checkConnection({ credential: input.credential, baseUrl: 'sk-secret-key-123 not a url' });
    expect(res).toBe('unreachable');
  });

  it('returns unreachable for a plain error carrying the credential, and leaks it nowhere', async () => {
    const secret = input.credential.value;
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    try {
      const got = await withHttp(() => Promise.reject(new Error(`boom ${secret}`))).checkConnection(input);
      expect(got).toBe('unreachable');
      expect(JSON.stringify(got)).not.toContain(secret);
      for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain(secret);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('returns unsupported with no calls when there is no credential', async () => {
    let calls = 0;
    const a = withHttp(() => {
      calls++;
      return Promise.resolve({ status: 200, json: { data: [] } });
    });
    expect(await a.checkConnection({ credential: null, baseUrl: null })).toBe('unsupported');
    expect(calls).toBe(0);
  });
});
