import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  EMAIL_ALREADY_USED_CODE,
  LOGIN_EMAIL_MISSING_CODE,
  LOGIN_EMAIL_NOT_VERIFIED_CODE,
  isEmailTaken,
  mapLoginProfile,
} from './identity-provider-source';

describe('mapLoginProfile', () => {
  const profile = { id: 'sub-1', email: 'Ann@Example.com', emailVerified: true };
  const none = () => Promise.resolve(false);

  it('refuses an unverified email before looking anything up', async () => {
    let looked = false;
    const taken = () => {
      looked = true;
      return Promise.resolve(false);
    };
    await expect(mapLoginProfile({ ...profile, emailVerified: false }, 'okta', taken)).rejects.toMatchObject({
      body: { code: LOGIN_EMAIL_NOT_VERIFIED_CODE },
    });
    expect(looked).toBe(false);
  });

  it('refuses an email that already belongs to a user who has not signed in with this account', async () => {
    await expect(mapLoginProfile(profile, 'okta', () => Promise.resolve(true))).rejects.toMatchObject({
      body: { code: EMAIL_ALREADY_USED_CODE },
    });
  });

  it('refuses a missing or blank email with its own code, not "already used"', async () => {
    for (const email of [undefined, null, '', '   ']) {
      await expect(mapLoginProfile({ ...profile, email }, 'okta', none)).rejects.toMatchObject({
        body: { code: LOGIN_EMAIL_MISSING_CODE },
      });
    }
  });

  it('asks about the lowercased email and the provider account', async () => {
    const seen: unknown[] = [];
    await mapLoginProfile(profile, 'okta', (email, providerId, accountId) => {
      seen.push([email, providerId, accountId]);
      return Promise.resolve(false);
    });
    expect(seen).toEqual([['ann@example.com', 'okta', 'sub-1']]);
  });

  it('accepts a verified, unused email', async () => {
    await expect(mapLoginProfile(profile, 'okta', none)).resolves.toEqual({});
  });

  it('tells the lookup who is linking, and nobody on a plain sign-in', async () => {
    const seen: unknown[] = [];
    const spy = (_e: string, _p: string, _a: string, linkingUserId?: string) => {
      seen.push(linkingUserId);
      return Promise.resolve(false);
    };
    await mapLoginProfile(profile, 'okta', spy);
    await mapLoginProfile(profile, 'okta', spy, 'user-1');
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

describe('no oidc literal gate in core and api', () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = join(dir, e.name);
      if (e.isDirectory()) return e.name === 'node_modules' || e.name === '__snapshots__' ? [] : walk(p);
      return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [p] : [];
    });
  const here = dirname(fileURLToPath(import.meta.url));

  it('has no quoted oidc plugin id in the api or core source', () => {
    const offenders = [join(here, '..'), join(here, '../../../../packages/core/src')]
      .flatMap(walk)
      .filter((f) => /['"`]oidc['"`]/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
