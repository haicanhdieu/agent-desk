import { readFileSync } from 'node:fs';
import { recordedTransport, runLoginContractChecks } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { githubLogin } from '../src/index';

const API = 'https://api.github.com';
const json = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const config = { clientId: 'Iv1.sample' };
const tokens = { accessToken: 'gho_sampletoken' };

const exchanges = (emails: unknown, status = 200): Parameters<typeof recordedTransport>[0] => [
  { method: 'GET', url: `${API}/user`, status: 200, body: json('login-user.json') },
  { method: 'GET', url: `${API}/user/emails`, status, body: emails },
];

const profileWith = (emails: unknown, status = 200) => {
  const t = recordedTransport(exchanges(emails, status));
  return githubLogin.create({ fetch: t.fetch }).profile({ tokens, fetch: t.fetch, config });
};

describe('github login plugin', () => {
  it('returns the verified primary email and the login as handle', async () => {
    expect(await profileWith(json('login-emails.json'))).toEqual({
      subject: '583231',
      email: 'octocat@example.com',
      emailVerified: true,
      name: 'The Octocat',
      handle: 'octocat',
    });
  });

  it('returns emailVerified false when the primary email is unverified', async () => {
    const profile = await profileWith([{ email: 'octocat@example.com', primary: true, verified: false }]);
    expect(profile.email).toBe('octocat@example.com');
    expect(profile.emailVerified).toBe(false);
  });

  it('returns email null when no email is visible', async () => {
    const profile = await profileWith([]);
    expect(profile.email).toBeNull();
    expect(profile.emailVerified).toBe(false);
    expect(profile.subject).toBe('583231');
  });

  it('returns email null and unverified when the emails call fails', async () => {
    const profile = await profileWith({ message: 'Forbidden' }, 403);
    expect(profile.email).toBeNull();
    expect(profile.emailVerified).toBe(false);
    expect(profile.handle).toBe('octocat');
    expect(profile.subject).toBe('583231');
  });

  it('names its logo by key, as the other login plugins do', () => {
    expect(githubLogin.manifest.logo).toBe('github');
  });

  it('describe uses the github endpoints', () => {
    const runtime = githubLogin.create({ fetch: recordedTransport([]).fetch });
    expect(runtime.describe(config)).toEqual({
      endpoints: {
        authorizationUrl: 'https://github.com/login/oauth/authorize',
        tokenUrl: 'https://github.com/login/oauth/access_token',
      },
      scopes: ['read:user', 'user:email'],
      pkce: false,
    });
  });

  it('guidance steps hold the callback url token', () => {
    expect(githubLogin.manifest.guidance.steps.some((s) => s.includes('{callbackUrl}'))).toBe(true);
  });

  it('config requires a clientId', () => {
    expect(githubLogin.config.safeParse({}).success).toBe(false);
    expect(githubLogin.config.safeParse(config).success).toBe(true);
  });
});

runLoginContractChecks(githubLogin, {
  sampleConfig: config,
  transport: exchanges(json('login-emails.json')),
  sampleProfileTokens: tokens,
});
