import { refreshSignIn } from '../src/sign-in';
import { describe, expect, it } from 'vitest';
import { PodAccessSchema, isAnswerRoute, isTemplateEnv, podAccessTemplateIds } from '@agentdesk/plugin-sdk';
import { codexPodAccess } from '../src/pod-access';

const KEY = { type: 'api_key', value: 'sk-proj-0123456789' } as const;

describe('codexPodAccess', () => {
  it('sends an API key as a bearer authorization on the OpenAI API host', () => {
    const a = codexPodAccess(KEY, null);
    expect(a?.credentials).toEqual([{ id: 'agent', value: KEY.value }]);
    expect(a?.routes).toHaveLength(1);
    expect(a?.routes[0]).toMatchObject({
      credentialId: 'agent',
      hosts: ['api.openai.com'],
      attach: { kind: 'header', name: 'authorization', prefix: 'Bearer ' },
    });
    expect(a?.env).toEqual([{ name: 'CODEX_API_KEY', credentialId: 'agent', placeholderPrefix: 'sk-proj-' }]);
    expect(PodAccessSchema.safeParse(a).success).toBe(true);
  });

  it("routes to a custom base URL's host, and no other", () => {
    const a = codexPodAccess(KEY, 'https://GW.example.com:8443/v1');
    expect(a?.routes.flatMap((r) => r.hosts)).toEqual(['gw.example.com:8443']);
    expect(PodAccessSchema.safeParse(a).success).toBe(true);
  });

  it('gives no route for a base URL that is not an address', () => {
    expect(codexPodAccess(KEY, 'not a url')).toBeNull();
  });

  it('gives nothing for a sign-in file', () => {
    expect(codexPodAccess({ type: 'auth_json', value: '{}' }, null)).toBeNull();
  });
});

const part = (claims: unknown) => Buffer.from(JSON.stringify(claims)).toString('base64url');
const jwt = (claims: unknown) => `${part({ alg: 'RS256' })}.${part(claims)}.stored-signature`;
const ACCESS = jwt({ exp: 1_900_000_000 });
const REFRESH = 'rt_invented-refresh-token';
const CLAIMS = {
  email: 'person@example.test',
  'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_account_id: 'acct-1' },
};
const file = (tokens: Record<string, unknown> = {}) =>
  JSON.stringify({
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: jwt({ ...CLAIMS, at_hash: 'not-kept' }),
      access_token: ACCESS,
      refresh_token: REFRESH,
      account_id: 'acct-1',
      ...tokens,
    },
    last_refresh: '2026-01-01T00:00:00Z',
  });
const signIn = (value = file()) => codexPodAccess({ type: 'auth_json', value }, null);

describe('codexPodAccess with a sign-in file', () => {
  const access = () => PodAccessSchema.parse(signIn());

  it('swaps the access token on the ChatGPT backend and answers the token endpoint itself', () => {
    const a = access();
    expect(a.credentials).toEqual([{ id: 'access', value: ACCESS }]);
    expect(a.routes.map((r) => [r.hosts, r.paths])).toEqual([
      [['chatgpt.com'], ['/backend-api/**']],
      [['auth.openai.com'], ['/oauth/token']],
    ]);
  });

  it('gives the pod the file with a placeholder, no refresh token and only the account claims', () => {
    const [entry] = access().env;
    if (!entry || !isTemplateEnv(entry)) throw new Error('expected a template');
    expect(entry.name).toBe('AGENT_CREDENTIAL_FILE');
    expect(podAccessTemplateIds(entry.template)).toEqual(['access']);
    const stored = JSON.parse(entry.template) as { tokens: Record<string, string>; last_refresh: string };
    expect(stored.tokens.account_id).toBe('acct-1');
    expect(stored.last_refresh).toBe('2026-01-01T00:00:00Z');
    const claims = Buffer.from(stored.tokens.id_token!.split('.')[1]!, 'base64url').toString('utf8');
    expect(JSON.parse(claims)).toEqual(CLAIMS);
  });

  it('holds no stored token in anything but the credential value', () => {
    const a = access();
    const rest = JSON.stringify([a.routes, a.env]);
    expect(rest).not.toContain(REFRESH);
    expect(rest).not.toContain(ACCESS);
    expect(rest).not.toContain('stored-signature');
    const answer = a.routes.flatMap((r) => (isAnswerRoute(r) ? [r.answer.body] : []))[0]!;
    expect(JSON.parse(answer)).toMatchObject({ access_token: '{{placeholder:access}}' });
  });

  it('declares nothing for a file it cannot use', () => {
    expect(signIn('not json')).toBeNull();
    expect(signIn('{}')).toBeNull();
    expect(signIn(file({ access_token: '' }))).toBeNull();
    expect(signIn(file({ refresh_token: undefined }))).toBeNull();
  });
});

describe('codex sign-in refresh deadline', () => {
  it('gives the token endpoint a deadline', async () => {
    let signal: AbortSignal | null | undefined;
    const value = JSON.stringify({ tokens: { access_token: 'invented-access', refresh_token: 'invented-refresh' } });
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
