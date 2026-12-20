import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentPluginId, type AgentRuntime, type PluginDeps } from '@agentdesk/plugin-sdk';
import { AgentModelsError, claudeAgent, LIST_TIMEOUT_MS } from '../src';

const GW = 'https://gw.example.com';
const KEY = { type: 'api_key', value: 'sk-ant-key-0123456789' } as const;
const OAUTH = { type: 'oauth_token', value: 'sk-ant-oat-0123456789' } as const;

interface Call {
  url: string;
  headers: Record<string, string>;
  init: RequestInit;
}

type Reply = { status: number; body?: unknown; raw?: string; headers?: Record<string, string> } | Error;

/** A fake `deps.fetch`: answers from `reply` and records each request. */
function fakeFetch(reply: (n: number, url: URL) => Reply): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    calls.push({ url: url.href, headers: { ...(init?.headers as Record<string, string>) }, init: init ?? {} });
    const r = reply(calls.length, url);
    if (r instanceof Error) return Promise.reject(r);
    const text = r.raw ?? (r.body === undefined ? '' : JSON.stringify(r.body));
    return Promise.resolve(
      new Response(text, { status: r.status, headers: { 'content-type': 'application/json', ...r.headers } }),
    );
  };
  return { fetch: fetchImpl as typeof fetch, calls };
}

function runtime(fetchImpl: typeof fetch): AgentRuntime {
  const deps: PluginDeps = {
    config: {},
    fetch: fetchImpl,
    now: () => new Date(0),
    publicOrigin: 'https://desk.example.com',
    log: { warn: () => undefined },
  };
  return claudeAgent.create(deps);
}

const ok = (data: unknown[], extra: Record<string, unknown> = {}): Reply => ({ status: 200, body: { data, ...extra } });

afterEach(() => vi.restoreAllMocks());

describe('claude manifest', () => {
  it('is the claude agent with the capability id claude-agent and the anthropic price provider', () => {
    expect(claudeAgent.manifest.id).toBe('claude');
    expect(agentPluginId(claudeAgent.manifest)).toBe('claude-agent');
    expect(claudeAgent.manifest.pricing).toEqual({ provider: 'anthropic' });
  });

  it('builtinModels are opus, sonnet and haiku', () => {
    expect(claudeAgent.manifest.capabilities.builtinModels).toEqual([
      { id: 'opus', label: 'opus' },
      { id: 'sonnet', label: 'sonnet' },
      { id: 'haiku', label: 'haiku' },
    ]);
  });

  it('declares the subscription token and API key credential types and the effort levels', () => {
    const c = claudeAgent.manifest.capabilities;
    expect(c.credentialTypes.map((t) => t.type)).toEqual(['oauth_token', 'api_key']);
    expect(c.effortLevels).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(c.supportsMaxTurns).toBe(true);
  });

  it('declares a secret shape that matches an Anthropic key', () => {
    const shapes = claudeAgent.manifest.secretShapes.map((s) => new RegExp(s));
    expect(shapes.some((s) => s.test(KEY.value))).toBe(true);
  });
});

describe('claude agent listModels', () => {
  it('sends x-api-key and anthropic-version for an API key', async () => {
    const f = fakeFetch(() => ok([{ id: 'm-1' }]));
    await runtime(f.fetch).listModels({ credential: KEY, baseUrl: GW });
    const h = f.calls[0]?.headers ?? {};
    expect(h['x-api-key']).toBe(KEY.value);
    expect(h['anthropic-version']).toBe('2023-06-01');
    expect(h['authorization']).toBeUndefined();
  });

  it('sends a Bearer token and the oauth beta header for an OAuth token, and no x-api-key', async () => {
    const f = fakeFetch(() => ok([{ id: 'm-1' }]));
    await runtime(f.fetch).listModels({ credential: OAUTH, baseUrl: GW });
    const h = f.calls[0]?.headers ?? {};
    expect(h['authorization']).toBe(`Bearer ${OAUTH.value}`);
    expect(h['anthropic-beta']).toBe('oauth-2025-04-20');
    expect(h['anthropic-version']).toBe('2023-06-01');
    expect(h['x-api-key']).toBeUndefined();
  });

  it('lists in the provider order, labels with display_name, and drops duplicates', async () => {
    const f = fakeFetch(() =>
      ok([{ id: 'm-5', display_name: 'Model Five' }, { id: 'm-1' }, { id: 'm-5' }, { id: 'm-4' }]),
    );
    const models = await runtime(f.fetch).listModels({ credential: KEY, baseUrl: GW });
    expect(models).toEqual([
      { id: 'm-5', label: 'Model Five' },
      { id: 'm-1', label: 'm-1' },
      { id: 'm-4', label: 'm-4' },
    ]);
  });

  it('follows has_more and last_id for at most five pages', async () => {
    const f = fakeFetch((n) => ok([{ id: `p${n}` }], { has_more: true, last_id: `p${n}` }));
    const models = await runtime(f.fetch).listModels({ credential: KEY, baseUrl: GW });
    expect(f.calls.map((c) => c.url.replace(GW, ''))).toEqual([
      '/v1/models?limit=1000',
      '/v1/models?limit=1000&after_id=p1',
      '/v1/models?limit=1000&after_id=p2',
      '/v1/models?limit=1000&after_id=p3',
      '/v1/models?limit=1000&after_id=p4',
    ]);
    expect(models.map((m) => m.id)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
  });

  it('accepts the OpenAI-style gateway body { data: [{ id }] }', async () => {
    const f = fakeFetch(() => ({ status: 200, body: { object: 'list', data: [{ id: 'gpt-x', object: 'model' }] } }));
    expect(await runtime(f.fetch).listModels({ credential: KEY, baseUrl: GW })).toEqual([
      { id: 'gpt-x', label: 'gpt-x' },
    ]);
  });

  it('appends to the address path: https://gw.example.com/anthropic/ gives /anthropic/v1/models', async () => {
    const f = fakeFetch(() => ok([{ id: 'm-1' }]));
    await runtime(f.fetch).listModels({ credential: KEY, baseUrl: `${GW}/anthropic/` });
    expect(f.calls[0]?.url).toBe(`${GW}/anthropic/v1/models?limit=1000`);
  });

  it('strips several trailing slashes from the address path', async () => {
    const f = fakeFetch(() => ok([{ id: 'm-1' }]));
    await runtime(f.fetch).listModels({ credential: KEY, baseUrl: `${GW}/a/b///` });
    expect(f.calls[0]?.url).toBe(`${GW}/a/b/v1/models?limit=1000`);
  });

  it('with no address calls https://api.anthropic.com/v1/models?limit=1000', async () => {
    const f = fakeFetch(() => ok([{ id: 'm-1' }]));
    await runtime(f.fetch).listModels({ credential: KEY, baseUrl: null });
    expect(f.calls[0]?.url).toBe('https://api.anthropic.com/v1/models?limit=1000');
  });

  it('keeps the trimmed id, so a padded id and its plain twin are one model', async () => {
    const f = fakeFetch(() => ok([{ id: ' m-1' }, { id: 'm-1' }, { id: 'm-2 ', display_name: 'Two' }]));
    expect(await runtime(f.fetch).listModels({ credential: KEY, baseUrl: GW })).toEqual([
      { id: 'm-1', label: 'm-1' },
      { id: 'm-2', label: 'Two' },
    ]);
  });

  it('drops ids that are not valid model ids', async () => {
    const f = fakeFetch(() => ok([{ id: 'bad id' }, { id: 'good-1' }]));
    const models = await runtime(f.fetch).listModels({ credential: KEY, baseUrl: GW });
    expect(models.map((m) => m.id)).toEqual(['good-1']);
  });

  it('refuses redirects: every request is sent with redirect manual', async () => {
    const f = fakeFetch(() => ok([]));
    await runtime(f.fetch).listModels({ credential: KEY, baseUrl: GW });
    expect(f.calls[0]?.init.redirect).toBe('manual');
  });

  describe('errors', () => {
    const BODY = 'upstream-body-leak-789';
    const cases: { name: string; kind: string; reply: () => Reply; baseUrl?: string }[] = [
      { name: '401', kind: 'rejected', reply: () => ({ status: 401, body: { error: BODY } }) },
      { name: '403', kind: 'rejected', reply: () => ({ status: 403, body: { error: BODY } }) },
      {
        name: '401 with a non-JSON body',
        kind: 'rejected',
        reply: () => ({ status: 401, raw: `<html>${BODY}</html>` }),
      },
      { name: '403 with an empty body', kind: 'rejected', reply: () => ({ status: 403, raw: '' }) },
      {
        name: '502 with a non-JSON body',
        kind: 'invalid',
        reply: () => ({ status: 502, raw: `<html>${BODY}</html>` }),
      },
      { name: '404', kind: 'invalid', reply: () => ({ status: 404, body: { error: BODY } }) },
      {
        name: 'a 200 with a non-JSON body',
        kind: 'invalid',
        reply: () => ({ status: 200, raw: `<html>${BODY}</html>` }),
      },
      { name: 'a body with the wrong shape', kind: 'invalid', reply: () => ({ status: 200, body: { foo: BODY } }) },
      {
        name: 'a 302',
        kind: 'unreachable',
        reply: () => ({ status: 302, raw: BODY, headers: { location: 'https://evil.example.com/' } }),
      },
      { name: 'a network error', kind: 'unreachable', reply: () => new Error(BODY) },
      { name: 'an http address', kind: 'unreachable', reply: () => ok([]), baseUrl: 'http://gw.example.com' },
      { name: 'a localhost address', kind: 'unreachable', reply: () => ok([]), baseUrl: 'https://localhost' },
    ];
    for (const c of cases) {
      it(`${c.name} gives ${c.kind}, leaking nothing`, async () => {
        const f = fakeFetch(c.reply);
        const err = await runtime(f.fetch)
          .listModels({ credential: KEY, baseUrl: c.baseUrl ?? GW })
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(AgentModelsError);
        const e = err as AgentModelsError;
        expect(e.kind).toBe(c.kind);
        expect(e.message).toBe(`agent models: ${c.kind}`);
        const text = `${String(e)} ${JSON.stringify(e)} ${String(e.cause ?? '')}`;
        expect(text).not.toContain(KEY.value);
        expect(text).not.toContain(BODY);
      });
    }

    it('an address the contract refuses never gets a request', async () => {
      const f = fakeFetch(() => ok([]));
      await runtime(f.fetch)
        .listModels({ credential: KEY, baseUrl: 'http://gw.example.com' })
        .catch(() => undefined);
      expect(f.calls).toHaveLength(0);
    });
  });

  describe('total deadline', () => {
    it('gives each page a signal and stops with unreachable once the budget is spent, without another request', async () => {
      let now = 1_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      const f = fakeFetch((n) => {
        now += LIST_TIMEOUT_MS;
        return ok([{ id: `p${n}` }], { has_more: true, last_id: `p${n}` });
      });
      const err = await runtime(f.fetch)
        .listModels({ credential: KEY, baseUrl: GW })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AgentModelsError);
      expect((err as AgentModelsError).kind).toBe('unreachable');
      expect(f.calls).toHaveLength(1);
      expect(f.calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
    });

    it('a slow provider times out as unreachable, leaking nothing', async () => {
      vi.useFakeTimers();
      try {
        const slow = ((_u: unknown, init?: RequestInit) =>
          new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => rej(new Error(`aborted ${KEY.value}`)));
          })) as typeof fetch;
        const pending = runtime(slow)
          .listModels({ credential: KEY, baseUrl: GW })
          .catch((e: unknown) => e);
        await vi.advanceTimersByTimeAsync(LIST_TIMEOUT_MS + 10);
        const err = await pending;
        expect(err).toBeInstanceOf(AgentModelsError);
        expect(String(err)).toBe('AgentModelsError: agent models: unreachable');
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe('claude agent credentialEnv and launchEnv', () => {
  const rt = runtime(fakeFetch(() => ok([])).fetch);

  it('credentialEnv names the runner env per type', () => {
    expect(rt.credentialEnv('oauth_token')).toBe('CLAUDE_CODE_OAUTH_TOKEN');
    expect(rt.credentialEnv('api_key')).toBe('ANTHROPIC_API_KEY');
  });

  it('credentialProxy carries both env types through the pod proxy, each in its own header', () => {
    expect(rt.credentialProxy?.('api_key')).toMatchObject({ upstream: 'https://api.anthropic.com', auth: 'x-api-key' });
    expect(rt.credentialProxy?.('oauth_token')).toMatchObject({
      upstream: 'https://api.anthropic.com',
      auth: 'bearer',
    });
    expect(rt.credentialProxy?.('auth_json')).toBeNull();
  });

  it('launchEnv sets the agent, model and address in order', () => {
    expect(rt.launchEnv({ model: 'sonnet[1m]', baseUrl: 'https://gw.example.com/a', credentialType: null })).toEqual([
      { name: 'AGENT', value: 'claude' },
      { name: 'AGENT_MODEL', value: 'sonnet[1m]' },
      { name: 'ANTHROPIC_MODEL', value: 'sonnet[1m]' },
      { name: 'ANTHROPIC_BASE_URL', value: 'https://gw.example.com/a' },
    ]);
  });

  it('launchEnv leaves out the address when there is none', () => {
    const names = rt.launchEnv({ model: 'opus', baseUrl: null, credentialType: null }).map((e) => e.name);
    expect(names).toEqual(['AGENT', 'AGENT_MODEL', 'ANTHROPIC_MODEL']);
  });

  it('launchEnv leaves out the model entries when the model is empty', () => {
    expect(rt.launchEnv({ model: '', baseUrl: null, credentialType: null })).toEqual([
      { name: 'AGENT', value: 'claude' },
    ]);
  });

  it('launchEnv adds AGENT_EFFORT only when an effort is set', () => {
    expect(rt.launchEnv({ model: '', baseUrl: null, credentialType: null, effort: 'high' })).toEqual([
      { name: 'AGENT', value: 'claude' },
      { name: 'AGENT_EFFORT', value: 'high' },
    ]);
    expect(rt.launchEnv({ model: '', baseUrl: null, credentialType: null, effort: null }).map((e) => e.name)).toEqual([
      'AGENT',
    ]);
  });
});

describe('claude agent checkConnection', () => {
  const input = { credential: { type: 'api_key', value: 'sk-secret-key-123' }, baseUrl: null } as const;

  it('returns ok for a list, even an empty one', async () => {
    expect(await runtime(fakeFetch(() => ok([])).fetch).checkConnection(input)).toBe('ok');
  });

  it('returns rejected on 401', async () => {
    expect(await runtime(fakeFetch(() => ({ status: 401, body: {} })).fetch).checkConnection(input)).toBe('rejected');
  });

  it('returns unreachable on a transport error', async () => {
    expect(await runtime(fakeFetch(() => new Error('x')).fetch).checkConnection(input)).toBe('unreachable');
  });

  it('returns invalid on an odd body', async () => {
    expect(await runtime(fakeFetch(() => ({ status: 200, body: { nope: 1 } })).fetch).checkConnection(input)).toBe(
      'invalid',
    );
  });

  it('returns unreachable, not a thrown error, for an address that is not a URL', async () => {
    const res = await runtime(fakeFetch(() => ok([])).fetch).checkConnection({
      credential: input.credential,
      baseUrl: 'sk-secret-key-123 not a url',
    });
    expect(res).toBe('unreachable');
  });

  it('returns unreachable for a plain error carrying the credential, and leaks it nowhere', async () => {
    const secret = input.credential.value;
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const got = await runtime(fakeFetch(() => new Error(`boom ${secret}`)).fetch).checkConnection(input);
    expect(got).toBe('unreachable');
    for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain(secret);
  });

  it('returns unsupported with no calls when there is no credential', async () => {
    const f = fakeFetch(() => ok([]));
    expect(await runtime(f.fetch).checkConnection({ credential: null, baseUrl: null })).toBe('unsupported');
    expect(f.calls).toHaveLength(0);
  });
});
