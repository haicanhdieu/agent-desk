import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PluginDeps } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { AgentModelsError, githubCopilotCliAgent } from '../src';
import { BUILTIN_MODELS, modelsUrl } from '../src/models';

const KEY = { type: 'api_key', value: 'sk-fake-copilot-key-123' } as const;
const TOKEN = { type: 'oauth_token', value: 'github_pat_fake_123' } as const;
const ADDRESS = 'https://h.example/v1';

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8'));

type Reply = { status: number; json?: unknown; text?: string } | Error;

/** A runtime over a fake network that answers every call with the reply. */
function recorder(reply: Reply) {
  const calls: { url: string; method: string | undefined; redirect: unknown; authorization: string | null }[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    calls.push({
      url: input instanceof URL ? input.href : typeof input === 'string' ? input : input.url,
      method: init?.method,
      redirect: init?.redirect,
      authorization: new Headers(init?.headers).get('authorization'),
    });
    if (reply instanceof Error) return Promise.reject(reply);
    return Promise.resolve(new Response(reply.text ?? JSON.stringify(reply.json), { status: reply.status }));
  };
  const deps: PluginDeps = {
    config: {},
    fetch: fetchImpl,
    now: () => new Date(0),
    publicOrigin: 'https://desk.example.com',
    log: { warn: () => undefined },
  };
  return { agent: githubCopilotCliAgent.create(deps), calls };
}

const OK: Reply = { status: 200, json: fixture('models-ok.json') };

describe('copilot launch', () => {
  it('names the credential variable of each type', () => {
    const { agent } = recorder(OK);
    expect(agent.credentialEnv('oauth_token')).toBe('COPILOT_GITHUB_TOKEN');
    expect(agent.credentialEnv('api_key')).toBe('COPILOT_PROVIDER_API_KEY');
    expect(agent.credentialEnv('auth_json')).toBeNull();
  });

  it('launchEnv gives an own provider its address and model, no key and no effort', () => {
    const { agent } = recorder(OK);
    const input = { baseUrl: ADDRESS, credentialType: 'api_key' as const, effort: 'high' };
    expect(agent.launchEnv({ ...input, model: 'gpt-6.2-sol' })).toEqual([
      { name: 'AGENT', value: 'github-copilot-cli' },
      { name: 'AGENT_MODEL', value: 'gpt-6.2-sol' },
      { name: 'AGENTDESK_COPILOT_BASE_URL', value: ADDRESS },
    ]);
    expect(agent.launchEnv({ ...input, model: '' }).map((e) => e.name)).toEqual([
      'AGENT',
      'AGENTDESK_COPILOT_BASE_URL',
    ]);
  });

  it.each(['oauth_token' as const, null])('launchEnv gives no address for %s', (credentialType) => {
    const { agent } = recorder(OK);
    expect(agent.launchEnv({ model: '', baseUrl: ADDRESS, credentialType })).toEqual([
      { name: 'AGENT', value: 'github-copilot-cli' },
    ]);
  });

  it('serves both sign-in choices through the broker', () => {
    const { agent } = recorder(OK);
    expect(agent.podAccess?.({ credential: KEY, baseUrl: ADDRESS })?.routes[0]?.hosts).toEqual(['h.example']);
    expect(agent.podAccess?.({ credential: TOKEN, baseUrl: null })).not.toBeNull();
  });
});

describe('copilot model list', () => {
  it.each(['https://h.example/v1', 'https://h.example/v1/'])('asks <address>/models for %s', async (baseUrl) => {
    const r = recorder(OK);
    const models = await r.agent.listModels({ credential: KEY, baseUrl });
    expect(r.calls).toEqual([
      { url: 'https://h.example/v1/models', method: 'GET', redirect: 'manual', authorization: `Bearer ${KEY.value}` },
    ]);
    expect(models).toEqual([
      { id: 'gpt-6.2-sol', label: 'gpt-6.2-sol' },
      { id: 'qwen/qwen4-coder', label: 'qwen/qwen4-coder' },
    ]);
  });

  it('drops hostile and repeated names', async () => {
    const names = ['ok-1', 'ok-1', 'a'.repeat(201), 'a\nb', '"; rm -rf /', '-flag', '', 7];
    const r = recorder({ status: 200, json: { data: names.map((id) => ({ id })) } });
    const models = await r.agent.listModels({ credential: KEY, baseUrl: ADDRESS });
    expect(models.map((m) => m.id)).toEqual(['ok-1']);
  });

  const failures: [string, Reply, string][] = [
    ['401', { status: 401, json: fixture('models-401.json') }, 'rejected'],
    ['403', { status: 403, json: {} }, 'rejected'],
    ['500', { status: 500, json: {} }, 'unreachable'],
    ['a redirect', { status: 302, json: {} }, 'unreachable'],
    ['network down', new Error(`down ${KEY.value}`), 'unreachable'],
    ['another 400', { status: 400, json: {} }, 'invalid'],
    ['odd body', { status: 200, json: fixture('models-bad.json') }, 'invalid'],
    ['not JSON', { status: 200, text: '<html>' }, 'invalid'],
    ['a huge body', { status: 200, text: ' '.repeat(1_000_001) }, 'invalid'],
  ];
  it.each(failures)('maps %s for the list and the check, leaking nothing', async (_name, reply, kind) => {
    const { agent } = recorder(reply);
    const err = await agent.listModels({ credential: KEY, baseUrl: ADDRESS }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentModelsError);
    expect((err as AgentModelsError).kind).toBe(kind);
    expect(JSON.stringify(err) + String(err)).not.toContain(KEY.value);
    expect(await agent.checkConnection({ credential: KEY, baseUrl: ADDRESS })).toBe(kind);
  });

  it('checkConnection is ok for a list and unsupported with no credential', async () => {
    expect(await recorder(OK).agent.checkConnection({ credential: KEY, baseUrl: ADDRESS })).toBe('ok');
    const r = recorder(OK);
    expect(await r.agent.checkConnection({ credential: null, baseUrl: ADDRESS })).toBe('unsupported');
    expect(r.calls).toHaveLength(0);
  });

  it.each([null, 'http://h.example/v1'])('makes no call for the address %s', async (baseUrl) => {
    const r = recorder(OK);
    await expect(r.agent.listModels({ credential: KEY, baseUrl })).rejects.toBeInstanceOf(AgentModelsError);
    expect(await r.agent.checkConnection({ credential: KEY, baseUrl })).toBe('unreachable');
    expect(r.calls).toHaveLength(0);
  });

  it('gives a GitHub token the six built-in names, with no call', async () => {
    const r = recorder(OK);
    const models = await r.agent.listModels({ credential: TOKEN, baseUrl: ADDRESS });
    expect(models).toEqual(BUILTIN_MODELS);
    expect(models).toHaveLength(6);
    expect(await r.agent.checkConnection({ credential: TOKEN, baseUrl: null })).toBe('unsupported');
    expect(r.calls).toHaveLength(0);
  });

  it('never crosses two agents with different addresses and keys', async () => {
    const r = recorder(OK);
    const other = { type: 'api_key', value: 'sk-other-456' } as const;
    await Promise.all([
      r.agent.listModels({ credential: KEY, baseUrl: 'https://a.example/v1' }),
      r.agent.listModels({ credential: other, baseUrl: 'https://b.example/v1' }),
    ]);
    expect(r.calls.map((c) => [c.url, c.authorization])).toEqual([
      ['https://a.example/v1/models', `Bearer ${KEY.value}`],
      ['https://b.example/v1/models', `Bearer ${other.value}`],
    ]);
  });
});

describe('copilot modelsUrl', () => {
  it.each(['https://h.example/v1?a=1', 'https://localhost/v1', 'ftp://h.example', ''])('refuses %s', (address) => {
    expect(() => modelsUrl(address)).toThrow(AgentModelsError);
  });
});
