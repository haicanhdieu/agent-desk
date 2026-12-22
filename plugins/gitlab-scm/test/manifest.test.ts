import { describe, expect, it } from 'vitest';
import { gitlabManifest } from '../src/index';

const field = (id: string) => {
  const m = gitlabManifest.connect.find((x) => x.id === id);
  if (!m || m.kind !== 'form') throw new Error(`no form method ${id}`);
  const [f] = m.fields;
  if (!f) throw new Error('no field');
  return { m, f };
};

describe('GitLab connect guidance', () => {
  it('the bot method names the three token types, who may create them and the role to give', () => {
    const { m, f } = field('bot');
    expect(m.description).toMatch(
      /service account personal access token, a project access token, or a group access token/,
    );
    for (const part of [
      /Service account personal access token/,
      /Project access token: .*Maintainer or Owner role to create it.*Developer/,
      /Group access token: .*Owner role to create it.*Developer.*Premium or Ultimate/,
      /api and write_repository scopes/,
      /GitLab shows the token value only once/,
      /The token must be active and not expired/,
      /Copy the token immediately after creating it/,
      /unavailable during a trial/,
    ]) {
      expect(f.help).toMatch(part);
    }
    expect([f.link, ...(f.moreLinks ?? [])]).toEqual([
      {
        label: 'Create a project access token',
        url: 'https://docs.gitlab.com/user/project/settings/project_access_tokens/',
      },
      { label: 'Create a group access token', url: 'https://docs.gitlab.com/user/group/settings/group_access_tokens/' },
      { label: 'Create a service account', url: 'https://docs.gitlab.com/user/profile/service_accounts/' },
      { label: 'Create a personal access token', url: 'https://docs.gitlab.com/user/profile/personal_access_tokens/' },
    ]);
  });

  it('the personal access token help gives the creation path, both scopes and the self-managed rule', () => {
    const { f } = field('pat');
    expect(f.help).toMatch(/Access > Personal access tokens/);
    expect(f.help).toMatch(/Legacy token/);
    expect(f.help).toMatch(/api and write_repository/);
    expect(f.help).toMatch(/GitLab Self-Managed.*your own GitLab host.*not gitlab\.com/);
    expect(f.help).toMatch(/displays the token value only once/);
    expect(f.help).toMatch(/not revoked, and not expired/);
    expect(f.help).toMatch(/Copy the token immediately after generating it/);
    expect(f.link).toEqual({
      label: 'Create a personal access token',
      url: 'https://gitlab.com/-/user_settings/personal_access_tokens',
    });
    expect(f.moreLinks).toEqual([
      {
        label: 'Personal access token documentation',
        url: 'https://docs.gitlab.com/user/profile/personal_access_tokens/',
      },
    ]);
  });
});
