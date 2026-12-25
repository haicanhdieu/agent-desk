import type { PluginDeps } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { AgentModelsError, opencodeAgent } from '../src';

type Reply = { status: number; json: unknown; headers?: Record<string, string> } | Error;

/** Deps whose fetch records each call and answers with `res`. No network. */
function recorder(res: Reply): { deps: PluginDeps; calls: string[]; seen: Record<string, string>[] } {
  const calls: string[] = [];
  const seen: Record<string, string>[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    calls.push(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    seen.push(Object.fromEntries(new Headers(init?.headers).entries()));
    if (res instanceof Error) return Promise.reject(res);
    return Promise.resolve(
      new Response(typeof res.json === 'string' ? res.json : JSON.stringify(res.json), {
        status: res.status,
        headers: res.headers,
      }),
    );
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

const EP = 'https://llm.example.com/v1';
const KEY = { type: 'api_key', value: 'sk-secret-key-123' } as const;
const AUTH = { type: 'auth_json', value: '[]' } as const;

const BUILTIN = [
  { id: 'opencode/big-pickle', label: 'Big Pickle (free)' },
  { id: 'opencode/deepseek-v4.1-flash-free', label: 'DeepSeek V4.1 Flash (free)' },
  { id: 'opencode/qwen4-max-free', label: 'Qwen4 Max (free)' },
  { id: 'opencode/nemotron-3.5-super-vl-free', label: 'Nemotron 3.5 Super VL (free)' },
];

const MODELS_OK = {
  object: 'list',
  data: [
    { id: 'org/model-a', object: 'model' },
    { id: 'model-b', object: 'model' },
  ],
};

const runtime = (res: Reply = { status: 200, json: {} }) => {
  const r = recorder(res);
  return { ...r, rt: opencodeAgent.create(r.deps) };
};
const configOf = (env: { name: string; value: string }[]): unknown => {
  const e = env.find((x) => x.name === 'OPENCODE_CONFIG_CONTENT');
  return e ? JSON.parse(e.value) : undefined;
};
const NATIVE = [
  { name: 'AGENT', value: 'opencode' },
  { name: 'OPENCODE_DISABLE_AUTOUPDATE', value: '1' },
  { name: 'AGENT_MODEL', value: 'anthropic/claude-sonnet-4-5' },
];

describe('opencode agent plugin env', () => {
  it('is the opencode agent with the built-in model names and no effort levels', () => {
    expect(opencodeAgent.manifest.id).toBe('opencode');
    expect(opencodeAgent.manifest.capabilities.builtinModels).toEqual(BUILTIN);
    expect(opencodeAgent.manifest.capabilities.effortLevels).toEqual([]);
    expect(opencodeAgent.manifest.capabilities.baseUrl?.requiredFor).toEqual(['api_key']);
  });

  it('credentialEnv: api_key is AGENTDESK_LLM_API_KEY, auth_json is null', () => {
    const { rt } = runtime();
    expect(rt.credentialEnv('api_key')).toBe('AGENTDESK_LLM_API_KEY');
    expect(rt.credentialEnv('auth_json')).toBeNull();
  });

  it('podAccess is wired and the credential proxy is gone', () => {
    const { rt } = runtime();
    expect('credentialProxy' in rt).toBe(false);
    expect(
      rt.podAccess?.({ credential: { type: 'api_key', value: 'sk-0123456789' }, baseUrl: EP })?.routes,
    ).toHaveLength(1);
    expect(rt.podAccess?.({ credential: { type: 'auth_json', value: '{}' }, baseUrl: EP })).toBeNull();
    const file = JSON.stringify([
      { id: 'c', integrationID: 'anthropic', label: 'a', active: true, value: { type: 'key', key: 'k' } },
    ]);
    expect(rt.podAccess?.({ credential: { type: 'auth_json', value: file }, baseUrl: null })?.routes[0]?.hosts).toEqual(
      ['api.anthropic.com'],
    );
  });

  it('own endpoint: AGENT, autoupdate off, prefixed model, and exactly the inline config', () => {
    const env = runtime().rt.launchEnv({ model: 'org/model-a', baseUrl: EP, credentialType: 'api_key', effort: null });
    expect(env.slice(0, 3)).toEqual([
      { name: 'AGENT', value: 'opencode' },
      { name: 'OPENCODE_DISABLE_AUTOUPDATE', value: '1' },
      { name: 'AGENT_MODEL', value: 'agentdesk/org/model-a' },
    ]);
    expect(env).toHaveLength(4);
    expect(configOf(env)).toEqual({
      provider: {
        agentdesk: {
          npm: '@ai-sdk/openai-compatible',
          name: 'Agent Desk',
          options: { baseURL: EP },
          env: ['AGENTDESK_LLM_API_KEY'],
          models: { 'org/model-a': { name: 'org/model-a' } },
        },
      },
    });
  });

  it('never puts a key in the env or config', () => {
    const env = runtime().rt.launchEnv({ model: 'm', baseUrl: EP, credentialType: 'api_key', effort: null });
    expect(JSON.stringify(env)).not.toContain(KEY.value);
  });

  it('with no model: no AGENT_MODEL and no models in the config', () => {
    const env = runtime().rt.launchEnv({ model: '', baseUrl: EP, credentialType: 'api_key', effort: null });
    expect(env.map((e) => e.name)).toEqual(['AGENT', 'OPENCODE_DISABLE_AUTOUPDATE', 'OPENCODE_CONFIG_CONTENT']);
    expect(configOf(env)).toMatchObject({ provider: { agentdesk: { models: {} } } });
  });

  it('api_key with no address: no config and the native model as typed', () => {
    const env = runtime().rt.launchEnv({
      model: 'anthropic/claude-sonnet-4-5',
      baseUrl: null,
      credentialType: 'api_key',
      effort: null,
    });
    expect(env).toEqual(NATIVE);
  });

  // The CLI's own choice for a ChatGPT sign-in is a WebSocket, which the credential broker refuses.
  it('turns the OpenAI WebSocket off for a credentials file', () => {
    const env = runtime().rt.launchEnv({ model: '', baseUrl: null, credentialType: 'auth_json', effort: null });
    expect(configOf(env)).toEqual({ provider: { openai: { options: { transport: 'http' } } } });
  });

  it.each([[null]])('credential %s: native model as typed and no config', (credentialType) => {
    const env = runtime().rt.launchEnv({
      model: 'anthropic/claude-sonnet-4-5',
      baseUrl: null,
      credentialType,
      effort: null,
    });
    expect(env).toEqual(NATIVE);
  });

  it('ignores an effort', () => {
    const env = runtime().rt.launchEnv({ model: '', baseUrl: null, credentialType: null, effort: 'high' });
    expect(env.map((e) => e.name)).toEqual(['AGENT', 'OPENCODE_DISABLE_AUTOUPDATE']);
  });

  it('an own-endpoint run with no address gets no config', () => {
    const env = runtime().rt.launchEnv({ model: 'm', baseUrl: null, credentialType: 'api_key', effort: null });
    expect(configOf(env)).toBeUndefined();
  });

  const hostile = ['a"b', 'x\ny', '}{', '"; rm -rf /', 'a'.repeat(100_000), '__proto__', '$(id)'];
  it.each(hostile)('hostile strings stay inside one provider object (%#)', (s) => {
    const env = runtime().rt.launchEnv({
      model: s,
      baseUrl: `https://h/${s}`,
      credentialType: 'api_key',
      effort: null,
    });
    const cfg = configOf(env) as {
      provider: Record<string, { options: { baseURL: string }; models: Record<string, unknown> }>;
    };
    expect(Object.keys(cfg)).toEqual(['provider']);
    expect(Object.keys(cfg.provider)).toEqual(['agentdesk']);
    expect(cfg.provider.agentdesk.options.baseURL).toBe(`https://h/${s}`);
    expect(Object.keys(cfg.provider.agentdesk.models)).toEqual([s]);
  });
});

describe('opencode agent plugin models and connection', () => {
  const call = { credential: KEY, baseUrl: EP };

  it('lists the ids of GET <base>/models with a Bearer key; a slash stays one id', async () => {
    const { rt, calls, seen } = runtime({ status: 200, json: MODELS_OK });
    const models = await rt.listModels(call);
    expect(calls).toEqual([`${EP}/models`]);
    expect(seen[0]).toMatchObject({ authorization: `Bearer ${KEY.value}` });
    expect(models.map((m) => m.id)).toEqual(['org/model-a', 'model-b']);
  });

  it('drops hostile model names', async () => {
    const { rt } = runtime({ status: 200, json: { data: [{ id: 'ok-1' }, { id: 'a b' }, { id: '"; rm -rf /' }] } });
    expect((await rt.listModels(call)).map((m) => m.id)).toEqual(['ok-1']);
  });

  it('auth_json lists the built-in names with zero calls', async () => {
    const { rt, calls } = runtime();
    expect(await rt.listModels({ credential: AUTH, baseUrl: null })).toEqual(BUILTIN);
    expect(calls).toHaveLength(0);
  });

  const failures: [string, Reply, string][] = [
    [
      'bad key',
      { status: 401, json: { error: { message: 'Incorrect API key provided: sk-xxxx', code: 'invalid_api_key' } } },
      'rejected',
    ],
    ['403', { status: 403, json: {} }, 'rejected'],
    ['network error', new Error('down sk-secret-key-123'), 'unreachable'],
    ['not a list', { status: 200, json: { status: 'ok', models: 'not-a-list' } }, 'invalid'],
    ['missing /models route', { status: 404, json: {} }, 'invalid'],
    ['500', { status: 500, json: {} }, 'invalid'],
    ['malformed JSON', { status: 200, json: 'not json{' }, 'invalid'],
    ['oversized body', { status: 200, json: 'x'.repeat(1_100_000) }, 'invalid'],
    ['redirect', { status: 302, json: '', headers: { location: 'https://evil.example.com/' } }, 'unreachable'],
  ];

  it.each(failures)('%s -> %s', async (_n, res, kind) => {
    const { rt } = runtime(res);
    const err = await rt.listModels(call).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentModelsError);
    expect((err as AgentModelsError).kind).toBe(kind);
    expect(JSON.stringify(err) + String(err)).not.toContain(KEY.value);
    expect(await rt.checkConnection(call)).toBe(kind);
  });

  it('checkConnection is ok for a model list', async () => {
    expect(await runtime({ status: 200, json: MODELS_OK }).rt.checkConnection(call)).toBe('ok');
  });

  it('checkConnection is unsupported with zero calls for auth_json and for no credential', async () => {
    const { rt, calls } = runtime({ status: 200, json: { data: [] } });
    expect(await rt.checkConnection({ credential: AUTH, baseUrl: null })).toBe('unsupported');
    expect(await rt.checkConnection({ credential: null, baseUrl: EP })).toBe('unsupported');
    expect(calls).toHaveLength(0);
  });

  it('an api_key with no address is unreachable without a call', async () => {
    const { rt, calls } = runtime({ status: 200, json: { data: [] } });
    expect(await rt.checkConnection({ credential: KEY, baseUrl: null })).toBe('unreachable');
    expect(calls).toHaveLength(0);
  });
});

describe('opencode credentials file expiry and refresh', () => {
  const stored = JSON.stringify([
    {
      id: 'c1',
      integrationID: 'openai',
      label: 'ChatGPT',
      active: true,
      value: {
        type: 'oauth',
        methodID: 'chatgpt-headless',
        refresh: 'rt-invented',
        access: 'a1',
        expires: 1_800_000_000_000,
      },
    },
    { id: 'c2', integrationID: 'anthropic', label: 'Key', active: true, value: { type: 'key', key: 'k' } },
  ]);
  const credential = { type: 'auth_json' as const, value: stored };

  it('reads the expiry of the sign-in in the file, or says it does not know', () => {
    const { rt } = runtime();
    expect(rt.signInExpiresAt?.(credential)).toBe('2027-01-15T08:00:00.000Z');
    expect(rt.signInExpiresAt?.({ type: 'auth_json', value: '[]' })).toBeNull();
    expect(rt.signInExpiresAt?.({ type: 'api_key', value: 'sk-x' })).toBeNull();
  });

  it('posts the refresh token to the token endpoint and returns the whole new file', async () => {
    const { rt, calls } = runtime({
      status: 200,
      json: { access_token: 'a2', refresh_token: 'rt-next', expires_in: 3600 },
    });
    const out = await rt.refreshSignIn!(credential);
    expect(calls).toEqual(['https://auth.openai.com/oauth/token']);
    expect(out.expiresAt).toBe('1970-01-01T01:00:00.000Z');
    const file = JSON.parse(out.value) as { value: Record<string, unknown> }[];
    expect(file[0]?.value).toMatchObject({ access: 'a2', refresh: 'rt-next', expires: 3_600_000 });
    expect(file[1]).toMatchObject({ integrationID: 'anthropic', value: { key: 'k' } });
  });

  it('throws reauth when the vendor refuses the token, with no value in the error', async () => {
    for (const status of [400, 401]) {
      const error = await runtime({ status, json: { error: 'invalid_grant' } }).rt.refreshSignIn!(credential).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toMatchObject({ code: 'reauth' });
      expect(String(error)).not.toContain('rt-invented');
    }
    await expect(runtime({ status: 503, json: {} }).rt.refreshSignIn!(credential)).rejects.toMatchObject({
      code: 'unavailable',
    });
  });
});
