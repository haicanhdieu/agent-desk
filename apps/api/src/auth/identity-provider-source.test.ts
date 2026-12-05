import { MemorySecretStore, type SecretStore } from '@agentdesk/core';
import { describe, expect, it } from 'vitest';
import {
  EMAIL_ALREADY_USED_CODE,
  OIDC_EMAIL_MISSING_CODE,
  OIDC_EMAIL_NOT_VERIFIED_CODE,
  bootIdentityProviderSource,
  configIdentityProviderSource,
  isEmailTaken,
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

describe('bootIdentityProviderSource', () => {
  const config = { AUTH_OIDC_PROVIDERS: [entry('okta', 'oidc-okta')] };

  it('serves the providers read at boot, without reading the secret store again', async () => {
    let reads = 0;
    const inner = new MemorySecretStore();
    await inner.put('oidc-okta', { value: 'okta-secret' });
    const counting: SecretStore = {
      put: (name, value) => inner.put(name, value),
      delete: (name) => inner.delete(name),
      get: (name) => {
        reads += 1;
        return inner.get(name);
      },
    };
    const source = await bootIdentityProviderSource(configIdentityProviderSource(config, counting));
    const first = await source.list();
    const second = await source.list();
    expect(first).toHaveLength(1);
    expect(second).toEqual(first);
    expect(reads).toBe(1);
  });

  it('keeps answering with the boot list when the secret store fails or gains a secret later', async () => {
    const inner = new MemorySecretStore();
    await inner.put('oidc-okta', { value: 'okta-secret' });
    let failing = false;
    const flaky: SecretStore = {
      put: (name, value) => inner.put(name, value),
      delete: (name) => inner.delete(name),
      get: (name) => (failing ? Promise.reject(new Error('store down')) : inner.get(name)),
    };
    const source = await bootIdentityProviderSource(configIdentityProviderSource(config, flaky));
    const atBoot = await source.list();
    failing = true;
    await expect(source.list()).resolves.toEqual(atBoot);
  });

  it('does not list a provider whose secret appeared after boot', async () => {
    const secrets = new MemorySecretStore();
    const source = await bootIdentityProviderSource(configIdentityProviderSource(config, secrets));
    await secrets.put('oidc-okta', { value: 'late' });
    expect(await source.list()).toEqual([]);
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

  it('refuses a missing or blank email with its own code, not "already used"', async () => {
    for (const email of [undefined, null, '', '   ']) {
      await expect(mapOidcProfile({ ...profile, email }, 'okta', none)).rejects.toMatchObject({
        body: { code: OIDC_EMAIL_MISSING_CODE },
      });
    }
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

  it('tells the lookup who is linking, and nobody on a plain sign-in', async () => {
    const seen: unknown[] = [];
    const spy = (_e: string, _p: string, _a: string, linkingUserId?: string) => {
      seen.push(linkingUserId);
      return Promise.resolve(false);
    };
    await mapOidcProfile(profile, 'okta', spy);
    await mapOidcProfile(profile, 'okta', spy, 'user-1');
    expect(seen).toEqual([undefined, 'user-1']);
  });
});

describe('isEmailTaken', () => {
  it('is free when no user owns the email', () => {
    expect(isEmailTaken(undefined, false, undefined)).toBe(false);
    expect(isEmailTaken(undefined, false, 'user-1')).toBe(false);
  });

  it('refuses a sign-in whose email belongs to a user with no account for this provider (BR-26)', () => {
    expect(isEmailTaken('user-1', false, undefined)).toBe(true);
  });

  it('lets a sign-in through for a user who already has this provider account', () => {
    expect(isEmailTaken('user-1', true, undefined)).toBe(false);
  });

  it('lets the signed-in owner of the email link a new provider account', () => {
    expect(isEmailTaken('user-1', false, 'user-1')).toBe(false);
  });

  it('still refuses a link when another user owns the email', () => {
    expect(isEmailTaken('user-2', false, 'user-1')).toBe(true);
  });
});

describe('signInMethods', () => {
  it('lists GitHub when configured and only the id and name of each OIDC provider', () => {
    const providers = [{ id: 'okta', name: 'Okta', issuer: 'https://o.example.com', clientId: 'c', clientSecret: 's' }];
    expect(signInMethods(true, providers)).toEqual({ github: true, oidc: [{ id: 'okta', name: 'Okta' }] });
    expect(signInMethods(false, [])).toEqual({ github: false, oidc: [] });
  });
});
