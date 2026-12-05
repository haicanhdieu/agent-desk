import { MemorySecretStore } from '@agentdesk/core';
import { describe, expect, it } from 'vitest';
import {
  EMAIL_ALREADY_USED_CODE,
  OIDC_EMAIL_NOT_VERIFIED_CODE,
  configIdentityProviderSource,
  mapOidcProfile,
  signInMethods,
} from './identity-provider-source';

const entry = (id: string, secretName: string) => ({
  id,
  name: id.toUpperCase(),
  issuer: `https://${id}.example.com`,
  clientId: `${id}-client`,
  clientSecretName: secretName,
});

describe('configIdentityProviderSource', () => {
  it('lists no provider when none is configured', async () => {
    const source = configIdentityProviderSource({ AUTH_OIDC_PROVIDERS: [] }, new MemorySecretStore());
    expect(await source.list()).toEqual([]);
  });

  it('reads each client secret by name from the secret store', async () => {
    const secrets = new MemorySecretStore();
    await secrets.put('oidc-okta', { value: 'okta-secret' });
    await secrets.put('oidc-keycloak', { value: 'kc-secret' });
    const source = configIdentityProviderSource(
      { AUTH_OIDC_PROVIDERS: [entry('okta', 'oidc-okta'), entry('keycloak', 'oidc-keycloak')] },
      secrets,
    );
    expect(await source.list()).toEqual([
      {
        id: 'okta',
        name: 'OKTA',
        issuer: 'https://okta.example.com',
        clientId: 'okta-client',
        clientSecret: 'okta-secret',
      },
      {
        id: 'keycloak',
        name: 'KEYCLOAK',
        issuer: 'https://keycloak.example.com',
        clientId: 'keycloak-client',
        clientSecret: 'kc-secret',
      },
    ]);
  });

  it('leaves out a provider whose secret is missing or empty, so it is never offered', async () => {
    const secrets = new MemorySecretStore();
    await secrets.put('oidc-empty', { value: '' });
    await secrets.put('oidc-ok', { value: 's' });
    const source = configIdentityProviderSource(
      {
        AUTH_OIDC_PROVIDERS: [entry('gone', 'oidc-gone'), entry('empty', 'oidc-empty'), entry('ok', 'oidc-ok')],
      },
      secrets,
    );
    expect((await source.list()).map((p) => p.id)).toEqual(['ok']);
  });
});

describe('mapOidcProfile', () => {
  const profile = { id: 'sub-1', email: 'Ann@Example.com', emailVerified: true };
  const none = () => Promise.resolve(false);

  it('refuses an unverified email before looking anything up', async () => {
    let looked = false;
    const taken = () => {
      looked = true;
      return Promise.resolve(false);
    };
    await expect(mapOidcProfile({ ...profile, emailVerified: false }, 'okta', taken)).rejects.toMatchObject({
      body: { code: OIDC_EMAIL_NOT_VERIFIED_CODE },
    });
    expect(looked).toBe(false);
  });

  it('refuses an email that already belongs to a user who has not signed in with this account', async () => {
    await expect(mapOidcProfile(profile, 'okta', () => Promise.resolve(true))).rejects.toMatchObject({
      body: { code: EMAIL_ALREADY_USED_CODE },
    });
  });

  it('asks about the lowercased email and the provider account', async () => {
    const seen: unknown[] = [];
    await mapOidcProfile(profile, 'okta', (email, providerId, accountId) => {
      seen.push([email, providerId, accountId]);
      return Promise.resolve(false);
    });
    expect(seen).toEqual([['ann@example.com', 'okta', 'sub-1']]);
  });

  it('accepts a verified, unused email', async () => {
    await expect(mapOidcProfile(profile, 'okta', none)).resolves.toEqual({});
  });
});

describe('signInMethods', () => {
  it('lists GitHub when configured and only the id and name of each OIDC provider', () => {
    const providers = [{ id: 'okta', name: 'Okta', issuer: 'https://o.example.com', clientId: 'c', clientSecret: 's' }];
    expect(signInMethods(true, providers)).toEqual({ github: true, oidc: [{ id: 'okta', name: 'Okta' }] });
    expect(signInMethods(false, [])).toEqual({ github: false, oidc: [] });
  });
});
