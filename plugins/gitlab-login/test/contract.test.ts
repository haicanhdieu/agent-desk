import { guideProblems, runLoginContractChecks } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { gitlabLogin } from '../src/index';

runLoginContractChecks(gitlabLogin, {
  sampleConfig: { clientId: 'app-id' },
  transport: [
    {
      method: 'GET',
      url: 'https://gitlab.com/api/v4/user',
      status: 200,
      body: {
        id: 4021,
        username: 'ada',
        name: 'Ada Lovelace',
        state: 'active',
        email: 'ada@example.test',
        confirmed_at: '2026-01-05T09:00:00.000Z',
      },
    },
  ],
  sampleProfileTokens: { accessToken: 'gloas-access-token-value' },
});

describe('GitLab sign-in guide', () => {
  const guide = gitlabLogin.manifest.guide ?? 'missing';

  it('has a safe sign-in guide', () => {
    expect(guideProblems(guide)).toEqual([]);
  });

  it('gives each value the manifest asks for its own guide steps', () => {
    for (const { label } of gitlabLogin.manifest.fields)
      expect(guide).toMatch(new RegExp(`^- \\*\\*${label}\\*\\*`, 'm'));
  });

  it('says in the guide what a person needs to sign in (BR-37)', () => {
    expect(guide).toContain('`<PUBLIC_ORIGIN>/auth/callback/<slug>`');
    expect(guide).toMatch(/verified email/i);
    expect(guide).toMatch(/invit/i);
    expect(guide).toMatch(/last enabled/i);
  });

  it('names in the guide what to set at the provider (BR-63)', () => {
    for (const t of ['Applications', 'Confidential', '`read_user`']) expect(guide).toContain(t);
  });

  it('gives the same menu path on the form as in the guide', () => {
    const step = gitlabLogin.manifest.guidance?.steps[0];
    for (const name of ['Edit profile', 'Access', 'Applications']) {
      expect(guide).toContain(name);
      expect(step).toContain(name);
    }
  });
});
