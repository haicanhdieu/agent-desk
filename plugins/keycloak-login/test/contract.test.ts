import { guideProblems } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { keycloakLogin } from '../src/index';

describe('Keycloak sign-in guide', () => {
  const guide = keycloakLogin.manifest.guide ?? 'missing';

  it('has a safe sign-in guide', () => {
    expect(guideProblems(guide)).toEqual([]);
  });

  it('gives each value the manifest asks for its own guide steps', () => {
    for (const { label } of keycloakLogin.manifest.fields)
      expect(guide).toMatch(new RegExp(`^- \\*\\*${label}\\*\\*`, 'm'));
  });

  it('says in the guide what a person needs to sign in (BR-37)', () => {
    expect(guide).toContain('`<PUBLIC_ORIGIN>/auth/callback/<slug>`');
    expect(guide).toMatch(/verified email/i);
    expect(guide).toMatch(/invit/i);
    expect(guide).toMatch(/last enabled/i);
  });

  it('names in the guide what to set at the provider (BR-63)', () => {
    for (const t of ['Client authentication', 'Standard flow', '/realms', 'Credentials', '`https`'])
      expect(guide).toContain(t);
  });
});
