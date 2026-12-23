import { describe, expect, it } from 'vitest';
import { PodAccessSchema, isAnswerRoute, isTemplateEnv, podAccessTemplateIds } from '@agentdesk/plugin-sdk';
import { refreshSignIn } from '../src/credentials-file';
import { opencodePodAccess } from '../src/pod-access';

const KEY = { type: 'api_key', value: 'sk-0123456789abcdef' } as const;

describe('opencodePodAccess', () => {
  it("sends an API key as a bearer authorization on the custom address's host, and no other", () => {
    const a = opencodePodAccess(KEY, 'https://GW.example.com:8443/v1');
    expect(a?.credentials).toEqual([{ id: 'agent', value: KEY.value }]);
    expect(a?.routes).toHaveLength(1);
    expect(a?.routes[0]).toMatchObject({
      credentialId: 'agent',
      hosts: ['gw.example.com:8443'],
      attach: { kind: 'header', name: 'authorization', prefix: 'Bearer ' },
    });
    expect(a?.env).toEqual([{ name: 'AGENTDESK_LLM_API_KEY', credentialId: 'agent', placeholderPrefix: 'sk-' }]);
    expect(PodAccessSchema.safeParse(a).success).toBe(true);
  });

  it('gives no route without an address or for one that is not an address', () => {
    expect(opencodePodAccess(KEY, null)).toBeNull();
    expect(opencodePodAccess(KEY, 'not a url')).toBeNull();
  });
});

const entry = (integrationID: string, value: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
  id: `cred_${integrationID}`,
  integrationID,
  label: integrationID,
  active: true,
  value,
  ...more,
});
const SIGN_IN = entry('openai', {
  type: 'oauth',
  methodID: 'chatgpt-browser',
  refresh: 'invented-refresh-token',
  access: 'invented-access-token',
  expires: 1_900_000_000_000,
  metadata: { accountID: 'acct-1', other: 'not-kept' },
});
const ANTHROPIC = entry('anthropic', { type: 'key', key: 'sk-ant-invented-key' });
const file = (...entries: unknown[]) => opencodePodAccess({ type: 'auth_json', value: JSON.stringify(entries) }, null);

describe('opencodePodAccess with a credentials file', () => {
  const both = () => PodAccessSchema.parse(file(SIGN_IN, ANTHROPIC));

  it('takes one credential and its own hosts per provider the file names', () => {
    const a = both();
    expect(a.credentials).toEqual([
      { id: 'openai', value: 'invented-access-token' },
      { id: 'anthropic', value: 'sk-ant-invented-key' },
    ]);
    expect(a.routes.map((r) => [r.hosts[0], isAnswerRoute(r) ? 'answer' : r.attach])).toEqual([
      ['chatgpt.com', { kind: 'header', name: 'authorization', prefix: 'Bearer ' }],
      ['auth.openai.com', 'answer'],
      ['api.anthropic.com', { kind: 'header', name: 'x-api-key' }],
    ]);
  });

  it('gives the pod the file with placeholders, no refresh token and only the account id', () => {
    const [env] = both().env;
    if (!env || !isTemplateEnv(env)) throw new Error('expected a template');
    expect(env.name).toBe('AGENT_CREDENTIAL_FILE');
    expect(podAccessTemplateIds(env.template)).toEqual(['openai', 'anthropic']);
    expect(JSON.parse(env.template)).toEqual([
      entry('openai', {
        type: 'oauth',
        methodID: 'chatgpt-browser',
        refresh: 'agentdesk-no-refresh-token',
        access: '{{placeholder:openai}}',
        expires: 1_900_000_000_000,
        metadata: { accountID: 'acct-1' },
      }),
      entry('anthropic', { type: 'key', key: '{{placeholder:anthropic}}' }),
    ]);
  });

  it('holds no stored token in anything but the credential values', () => {
    const rest = JSON.stringify([both().routes, both().env]);
    expect(rest).not.toMatch(/invented-(refresh|access)-token|sk-ant-invented/);
  });

  // The CLI reads an id token from the refresh answer and fails without one.
  it('answers a refresh with an unsigned id token that holds only the account id', () => {
    const answer = both().routes.flatMap((r) => (isAnswerRoute(r) ? [r.answer.body] : []))[0]!;
    const { id_token: idToken } = JSON.parse(answer) as { id_token: string };
    const claims = Buffer.from(idToken.split('.')[1]!, 'base64url').toString('utf8');
    expect(JSON.parse(claims)).toEqual({ chatgpt_account_id: 'acct-1' });
  });

  it('leaves out an inactive credential', () => {
    const access = file(SIGN_IN, { ...ANTHROPIC, active: false });
    expect(access?.credentials.map((c) => c.id)).toEqual(['openai']);
    expect(JSON.stringify(access)).not.toContain('anthropic');
  });

  // A provider whose hosts the plugin does not know would reach the pod as a real value.
  it('declares nothing for a file it cannot put wholly behind the broker', () => {
    expect(file(SIGN_IN, entry('mystery', { type: 'key', key: 'k' }))).toBeNull();
    expect(file(entry('anthropic', { ...SIGN_IN.value }))).toBeNull();
    expect(file(entry('openai', { ...SIGN_IN.value, methodID: 'something-new' }))).toBeNull();
    expect(file({ ...ANTHROPIC, active: false })).toBeNull();
    expect(file()).toBeNull();
    expect(opencodePodAccess({ type: 'auth_json', value: 'not json' }, null)).toBeNull();
  });
});

describe('opencode sign-in refresh deadline', () => {
  it('gives the token endpoint a deadline', async () => {
    let signal: AbortSignal | null | undefined;
    const value = JSON.stringify([
      entry('openai', {
        type: 'oauth',
        methodID: 'chatgpt-browser',
        refresh: 'invented-refresh',
        access: 'a',
        expires: 0,
      }),
    ]);
    await refreshSignIn(value, {
      now: () => new Date(0),
      fetch: (_url, init) => {
        signal = init?.signal;
        return Promise.resolve(new Response('', { status: 503 }));
      },
    }).catch(() => undefined);
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});
