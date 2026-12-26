import { describe, expect, it } from 'vitest';
import { githubManifest } from '../src/index';

const method = (id: string) => {
  const found = githubManifest.connect.find((m) => m.id === id);
  if (!found) throw new Error(`no method ${id}`);
  return found;
};
const appFields = () => {
  const m = method('app');
  if (m.kind !== 'redirect' || !m.setup) throw new Error('app method has no setup fields');
  return m.setup;
};
const tokenField = () => {
  const m = method('token');
  if (m.kind !== 'form') throw new Error('token method is not a form');
  const [f] = m.fields;
  if (!f) throw new Error('no token field');
  return f;
};

describe('GitHub connect guidance', () => {
  it('every GitHub App field has help and a link to where its value comes from', () => {
    const fields = appFields();
    expect(fields.map((f) => f.key)).toEqual(['appId', 'slug', 'privateKey', 'clientId', 'clientSecret']);
    for (const f of fields) {
      expect(f.help, f.key).toBeTruthy();
      expect(f.link?.url, f.key).toMatch(/^https:\/\//);
    }
    const byKey = Object.fromEntries(fields.map((f) => [f.key, f]));
    expect(byKey['appId']?.link).toEqual({
      label: 'Open GitHub App settings',
      url: 'https://github.com/settings/apps',
    });
    expect(byKey['slug']?.link?.label).toBe('Find your app slug');
    expect(byKey['privateKey']?.link).toEqual({
      label: 'How to generate a private key',
      url: 'https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps',
    });
    expect(byKey['clientId']?.help).toMatch(/must also provide the matching Client secret/);
    expect(byKey['clientSecret']?.help).toMatch(/must also provide the matching Client ID/);
  });

  it('the new App links fill in the Setup URL, the permissions and no webhook, for a person and an organization', () => {
    const m = method('app');
    const registration = m.kind === 'redirect' ? m.registration : undefined;
    const create = new URL(registration?.create.url ?? '');
    const owner = registration?.owner?.url ?? '';
    expect(create.origin + create.pathname).toBe('https://github.com/settings/apps/new');
    expect(owner.split('?')[0]).toBe('https://github.com/organizations/{owner}/settings/apps/new');
    for (const url of [create, new URL(owner)]) {
      expect(Object.fromEntries(url.searchParams)).toEqual({
        url: '{origin}',
        setup_url: '{returnAddress}',
        public: 'false',
        webhook_active: 'false',
        contents: 'write',
        issues: 'write',
        pull_requests: 'write',
      });
    }
    expect(registration?.returnAddress.label).toBe('Setup URL');
    expect(registration?.returnAddress.help).toMatch(/Without it, GitHub does not bring you back/);
  });

  it('the help says where GitHub keeps the keys and when the client fields must stay empty', () => {
    const byKey = Object.fromEntries(appFields().map((f) => [f.key, f]));
    expect(byKey['privateKey']?.help).toMatch(/"New key" under "Key pairs"/);
    expect(byKey['clientId']?.help).toMatch(/Leave this field empty unless/);
    expect(byKey['clientId']?.optional).toBe(true);
    expect(byKey['clientSecret']?.optional).toBe(true);
  });

  it('the GitHub App method explains the installation and the permissions to grant', () => {
    const m = method('app');
    expect(m.description).toMatch(/GitHub will open the installation page/);
    expect(m.note).toMatch(
      /Contents \(Read and write\), Issues \(Read and write\), and Pull requests \(Read and write\)/,
    );
  });

  it('the personal access token help covers fine-grained permissions, classic scope and both links', () => {
    const f = tokenField();
    expect(f.help).toMatch(
      /Contents: Read and write; Issues: Read and write; Pull requests: Read and write; Metadata: Read/,
    );
    expect(f.help).toMatch(/Copy the token when GitHub displays it/);
    expect(f.help).toMatch(/Keep it secret like a password/);
    expect(f.help).toMatch(/select the repo scope/);
    expect(f.help).toMatch(/use a GitHub App connection instead/);
    expect(f.help).toMatch(/cannot view the token value again/);
    expect(f.link).toEqual({
      label: 'Create a fine-grained token',
      url: 'https://github.com/settings/personal-access-tokens/new',
    });
    expect(f.moreLinks).toEqual([{ label: 'Classic token settings', url: 'https://github.com/settings/tokens' }]);
  });
});
