import { guideProblems } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { oidcLogin } from '../src/index';

describe('OpenID Connect sign-in guide', () => {
  const guide = oidcLogin.manifest.guide ?? 'missing';

  it('has a safe sign-in guide', () => {
    expect(guideProblems(guide)).toEqual([]);
  });

  it('gives each value the manifest asks for its own guide steps', () => {
    for (const { label } of oidcLogin.manifest.fields)
      expect(guide).toMatch(new RegExp(`^- \\*\\*${label}\\*\\*`, 'm'));
  });

  it('says in the guide what a person needs to sign in (BR-37)', () => {
    expect(guide).toContain('`<PUBLIC_ORIGIN>/auth/callback/<slug>`');
    expect(guide).toMatch(/verified email/i);
    expect(guide).toMatch(/invit/i);
    expect(guide).toMatch(/last enabled/i);
  });

  it('names in the guide what to set at the provider (BR-63)', () => {
    for (const t of ['.well-known/openid-configuration', 'authorization code', '`openid`', '`https`'])
      expect(guide).toContain(t);
  });
});
