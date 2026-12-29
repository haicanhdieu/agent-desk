import { guideProblems, runLoginContractChecks } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { githubLogin } from '../src/index';

const API = 'https://api.github.com';

runLoginContractChecks(githubLogin, {
  sampleConfig: { clientId: 'Iv1.sample' },
  transport: [
    { method: 'GET', url: `${API}/user`, status: 200, body: { login: 'octocat', id: 583231, name: 'The Octocat' } },
    {
      method: 'GET',
      url: `${API}/user/emails`,
      status: 200,
      body: [{ email: 'octocat@example.com', primary: true, verified: true }],
    },
  ],
  sampleProfileTokens: { accessToken: 'gho_sampletoken' },
});

describe('GitHub sign-in guide', () => {
  const guide = githubLogin.manifest.guide ?? 'missing';

  it('has a safe sign-in guide', () => {
    expect(guideProblems(guide)).toEqual([]);
  });

  it('gives each value the manifest asks for its own guide steps', () => {
    for (const { label } of githubLogin.manifest.fields)
      expect(guide).toMatch(new RegExp(`^- \\*\\*${label}\\*\\*`, 'm'));
  });

  it('says in the guide what a person needs to sign in (BR-37)', () => {
    expect(guide).toContain('`<PUBLIC_ORIGIN>/auth/callback/<slug>`');
    expect(guide).toMatch(/verified email/i);
    expect(guide).toMatch(/invit/i);
    expect(guide).toMatch(/last enabled/i);
  });

  it('names in the guide what to set at the provider (BR-36, BR-63)', () => {
    for (const t of [
      'OAuth App',
      'not the',
      'github.com/settings',
      '`read:user`',
      '`user:email`',
      '/api/connections/github/callback',
    ])
      expect(guide).toContain(t);
  });
});
