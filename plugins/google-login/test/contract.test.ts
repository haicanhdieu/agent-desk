import { guideProblems } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { googleLogin } from '../src/index';

describe('Google sign-in guide', () => {
  const guide = googleLogin.manifest.guide ?? 'missing';

  it('has a safe sign-in guide', () => {
    expect(guideProblems(guide)).toEqual([]);
  });

  it('gives each value the manifest asks for its own guide steps', () => {
    for (const { label } of googleLogin.manifest.fields)
      expect(guide).toMatch(new RegExp(`^- \\*\\*${label}\\*\\*`, 'm'));
  });

  it('says in the guide what a person needs to sign in (BR-37)', () => {
    expect(guide).toContain('`<PUBLIC_ORIGIN>/auth/callback/<slug>`');
    expect(guide).toMatch(/verified email/i);
    expect(guide).toMatch(/invit/i);
    expect(guide).toMatch(/last enabled/i);
  });

  it('names in the guide what to set at the provider (BR-63)', () => {
    for (const t of ['OAuth client', 'Web application', '`openid`', '`email`', '`profile`']) expect(guide).toContain(t);
  });

  it('gives the same menu path on the form as in the guide', () => {
    const step = googleLogin.manifest.guidance?.steps[0];
    for (const name of ['Google Auth Platform', 'Clients']) {
      expect(guide).toContain(name);
      expect(step).toContain(name);
    }
  });
});
