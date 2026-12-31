import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PluginDeps } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { AgentModelsError, geminiCliAgent } from '../src';
import { BUILTIN_MODELS } from '../src/models';

const KEY = { type: 'api_key', value: 'fake-gemini-key-123' } as const;
const VERTEX = { type: 'oauth_token', value: 'fake-vertex-key-123' } as const;
const FILE = {
  type: 'auth_json',
  value: JSON.stringify({ access_token: 'fake-access', refresh_token: 'fake-refresh', expiry_date: 1_800_000_000_000 }),
} as const;
const URL_LIST = 'https://generativelanguage.googleapis.com/v1beta/models';

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8'));

type Reply = { status: number; json?: unknown; text?: string } | Error;

/** A runtime over a fake network that answers the replies in turn, repeating the last. */
function recorder(...replies: Reply[]) {
  return recorderWith({}, ...replies);
}

function recorderWith(config: PluginDeps['config'], ...replies: Reply[]) {
  const calls: string[] = [];
  const seen: Record<string, string>[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    calls.push(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    seen.push(Object.fromEntries(new Headers(init?.headers).entries()));
    const res = replies[Math.min(calls.length, replies.length) - 1];
    if (res === undefined || res instanceof Error) return Promise.reject(res);
    return Promise.resolve(new Response(res.text ?? JSON.stringify(res.json), { status: res.status }));
  };
  const deps: PluginDeps = {
    config,
    fetch: fetchImpl,
    now: () => new Date(0),
    publicOrigin: 'https://desk.example.com',
    log: { warn: () => undefined },
  };
  return { agent: geminiCliAgent.create(deps), calls, seen };
}

const OK: Reply = { status: 200, json: fixture('models-ok.json') };
const model = (name: string) => ({ name, supportedGenerationMethods: ['generateContent'] });

describe('gemini launch', () => {
  it('names the credential variable of each type', () => {
    const { agent } = recorder(OK);
    expect(agent.credentialEnv('api_key')).toBe('GEMINI_API_KEY');
    expect(agent.credentialEnv('oauth_token')).toBe('GOOGLE_API_KEY');
    expect(agent.credentialEnv('auth_json')).toBeNull();
  });

  // The values runner/prepare.sh picks the settings of a choice by.
  it.each([
    { credential: KEY, signIn: 'api_key' },
    { credential: VERTEX, signIn: 'vertex' },
    { credential: FILE, signIn: 'file' },
  ])('launchEnv says the $signIn sign-in, the model and no credential', ({ credential, signIn }) => {
    const { agent } = recorder(OK);
    const input = { baseUrl: 'https://gw.example.com', credentialType: credential.type, effort: 'high' };
    expect(agent.launchEnv({ ...input, model: 'gemini-2.5-pro' })).toEqual([
      { name: 'AGENT', value: 'gemini-cli' },
      { name: 'AGENTDESK_GEMINI_SIGN_IN', value: signIn },
      { name: 'AGENT_MODEL', value: 'gemini-2.5-pro' },
    ]);
    expect(agent.launchEnv({ ...input, model: '' }).map((e) => e.name)).toEqual(['AGENT', 'AGENTDESK_GEMINI_SIGN_IN']);
  });

  it('launchEnv names no sign-in without a credential', () => {
    const { agent } = recorder(OK);
    expect(agent.launchEnv({ model: '', baseUrl: null, credentialType: null })).toEqual([
      { name: 'AGENT', value: 'gemini-cli' },
    ]);
  });

  it('serves each sign-in choice through the broker', () => {
    const { agent } = recorder(OK);
    const hosts = (credential: typeof KEY | typeof VERTEX | typeof FILE) =>
      agent.podAccess?.({ credential, baseUrl: null })?.routes[0]?.hosts;
    expect(hosts(KEY)).toEqual(['generativelanguage.googleapis.com']);
    expect(hosts(VERTEX)).toContain('aiplatform.googleapis.com');
    expect(hosts(FILE)).toEqual(['cloudcode-pa.googleapis.com']);
  });

  it('reads the expiry and renews only a sign-in file', async () => {
    const { agent, calls } = recorder(OK);
    expect(agent.signInExpiresAt?.(FILE)).toBe('2027-01-15T08:00:00.000Z');
    expect(agent.signInExpiresAt?.(KEY)).toBeNull();
    await expect(agent.refreshSignIn?.({ type: 'auth_json', value: 'not a file' })).rejects.toMatchObject({
      code: 'reauth',
    });
    expect(calls).toHaveLength(0);
  });

  it('renews with the app of its deps.config', async () => {
    const config = {
      AGENTDESK_GEMINI_OAUTH_CLIENT_ID: 'fake-client-id',
      AGENTDESK_GEMINI_OAUTH_CLIENT_SECRET: 'fake-client-secret',
    };
    const renewed: Reply = { status: 200, json: { access_token: 'fake-access-2', expires_in: 3600 } };
    const { agent, calls } = recorderWith(config, renewed);
    const next = await agent.refreshSignIn?.({ type: 'auth_json', value: FILE.value });
    expect(calls).toEqual(['https://oauth2.googleapis.com/token']);
    expect(next?.expiresAt).toBe('1970-01-01T01:00:00.000Z');
  });
});

describe('gemini sign-in renewal request', () => {
  // A 307 or 308 would send the client secret and the refresh token on to another address.
  it('follows no redirect', async () => {
    const redirects: (string | undefined)[] = [];
    const agent = geminiCliAgent.create({
      config: {
        AGENTDESK_GEMINI_OAUTH_CLIENT_ID: 'fake-client-id',
        AGENTDESK_GEMINI_OAUTH_CLIENT_SECRET: 'fake-client-secret',
      },
      fetch: (_input, init) => {
        redirects.push(init?.redirect);
        return Promise.resolve(new Response(null, { status: 307, headers: { location: 'https://other.test' } }));
      },
      now: () => new Date(0),
      publicOrigin: 'https://desk.example.com',
      log: { warn: () => undefined },
    });
    await expect(agent.refreshSignIn?.({ type: 'auth_json', value: FILE.value })).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(redirects).toEqual(['manual']);
  });
});

describe('gemini model list', () => {
  it('asks Google with the key in a header and keeps the models that generate content', async () => {
    const r = recorder(OK);
    const models = await r.agent.listModels({ credential: KEY, baseUrl: 'https://other.example.com' });
    expect(r.calls).toEqual([URL_LIST]);
    expect(r.calls[0]).not.toContain(KEY.value);
    expect(r.seen[0]?.['x-goog-api-key']).toBe(KEY.value);
    expect(models).toEqual([
      { id: 'gemini-2.5-pro', label: 'gemini-2.5-pro' },
      { id: 'gemini-2.5-flash', label: 'gemini-2.5-flash' },
    ]);
  });

  it('follows nextPageToken', async () => {
    const r = recorder(
      { status: 200, json: { models: [model('models/gemini-a')], nextPageToken: 'p 2&x' } },
      { status: 200, json: { models: [model('models/gemini-b'), model('models/gemini-a')] } },
    );
    const models = await r.agent.listModels({ credential: KEY, baseUrl: null });
    expect(r.calls).toEqual([URL_LIST, `${URL_LIST}?pageToken=p+2%26x`]);
    expect(models.map((m) => m.id)).toEqual(['gemini-a', 'gemini-b']);
  });

  it('stops asking when the pages never end', async () => {
    const r = recorder({ status: 200, json: { models: [model('models/gemini-a')], nextPageToken: 'again' } });
    const err = await r.agent.listModels({ credential: KEY, baseUrl: null }).catch((e: unknown) => e);
    expect((err as AgentModelsError).kind).toBe('invalid');
    expect(r.calls).toHaveLength(20);
  });

  it('drops a name that is not a valid model id', async () => {
    const names = ['models/ok-1', `models/${'a'.repeat(201)}`, 'models/a\nb', 'models/"; rm -rf /', 'models/', 7];
    const r = recorder({
      status: 200,
      json: { models: names.map((name) => ({ name, supportedGenerationMethods: ['generateContent'] })) },
    });
    const models = await r.agent.listModels({ credential: KEY, baseUrl: null });
    expect(models.map((m) => m.id)).toEqual(['ok-1']);
  });

  it.each([VERTEX, FILE])('gives the built-in names for $type, with no call', async (credential) => {
    const r = recorder(OK);
    expect(await r.agent.listModels({ credential, baseUrl: null })).toEqual(BUILTIN_MODELS);
    expect(await r.agent.checkConnection({ credential, baseUrl: null })).toBe('unsupported');
    expect(r.calls).toHaveLength(0);
  });

  const keyInvalid = { error: { code: 400, details: [{ reason: 'API_KEY_INVALID' }] } };
  const failures: [string, Reply, string][] = [
    ['400 key invalid', { status: 400, json: keyInvalid }, 'rejected'],
    ['another 400', { status: 400, json: { error: { code: 400 } } }, 'invalid'],
    ['401', { status: 401, json: fixture('models-401.json') }, 'rejected'],
    ['403', { status: 403, json: {} }, 'rejected'],
    ['500', { status: 500, json: {} }, 'unreachable'],
    ['a redirect', { status: 302, json: {} }, 'unreachable'],
    ['network down', new Error(`down ${KEY.value}`), 'unreachable'],
    ['odd body', { status: 200, json: fixture('models-bad.json') }, 'invalid'],
    ['not JSON', { status: 200, text: '<html>' }, 'invalid'],
    ['a huge body', { status: 200, text: ' '.repeat(1_000_001) }, 'invalid'],
  ];
  it.each(failures)('maps %s for the list and the check, leaking nothing', async (_name, reply, kind) => {
    const { agent } = recorder(reply);
    const err = await agent.listModels({ credential: KEY, baseUrl: null }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentModelsError);
    expect((err as AgentModelsError).kind).toBe(kind);
    expect(JSON.stringify(err) + String(err)).not.toContain(KEY.value);
    expect(await agent.checkConnection({ credential: KEY, baseUrl: null })).toBe(kind);
  });

  it('checkConnection is ok for a list and unsupported with no credential', async () => {
    expect(await recorder(OK).agent.checkConnection({ credential: KEY, baseUrl: null })).toBe('ok');
    const r = recorder(OK);
    expect(await r.agent.checkConnection({ credential: null, baseUrl: null })).toBe('unsupported');
    expect(r.calls).toHaveLength(0);
  });
});
