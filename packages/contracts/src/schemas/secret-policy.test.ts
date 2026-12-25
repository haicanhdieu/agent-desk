import { describe, expect, it } from 'vitest';
import { ExposedSecretPolicy, ProjectSecretPolicyDto, PutSecretPolicyRequest, SecretPolicyDto } from '../index';

describe('ExposedSecretPolicy', () => {
  it('lists the three policies', () => {
    expect(ExposedSecretPolicy.options).toEqual(['allowed', 'owner_only', 'forbidden']);
  });
});

describe('SecretPolicyDto', () => {
  it('parses a policy with its audit fields, null when never set', () => {
    expect(SecretPolicyDto.safeParse({ policy: 'allowed', updatedAt: null, updatedBy: null }).success).toBe(true);
    expect(
      SecretPolicyDto.safeParse({
        policy: 'forbidden',
        updatedAt: '2026-12-20T00:00:00.000Z',
        updatedBy: 'user_abc123',
      }).success,
    ).toBe(true);
  });
  it('rejects an exposedSecrets key', () => {
    expect(
      SecretPolicyDto.safeParse({ policy: 'allowed', updatedAt: null, updatedBy: null, exposedSecrets: 'allowed' })
        .success,
    ).toBe(false);
  });
});

describe('PutSecretPolicyRequest', () => {
  it('parses each policy', () => {
    for (const policy of ['allowed', 'owner_only', 'forbidden']) {
      expect(PutSecretPolicyRequest.safeParse({ policy }).success).toBe(true);
    }
  });
  it('refuses another value with its message on policy', () => {
    const r = PutSecretPolicyRequest.safeParse({ policy: 'nobody' });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]).toMatchObject({ message: 'Pick Allowed, Owner only or Forbidden.', path: ['policy'] });
    const missing = PutSecretPolicyRequest.safeParse({});
    expect(missing.error?.issues[0]).toMatchObject({
      message: 'Pick Allowed, Owner only or Forbidden.',
      path: ['policy'],
    });
  });
  it('rejects an exposedSecrets key', () => {
    expect(PutSecretPolicyRequest.safeParse({ policy: 'allowed', exposedSecrets: 'allowed' }).success).toBe(false);
  });
});

describe('ProjectSecretPolicyDto', () => {
  it('has the policy and canAddExposed only', () => {
    expect(ProjectSecretPolicyDto.safeParse({ policy: 'owner_only', canAddExposed: false }).success).toBe(true);
    expect(ProjectSecretPolicyDto.safeParse({ policy: 'owner_only' }).success).toBe(false);
    expect(ProjectSecretPolicyDto.safeParse({ policy: 'owner_only', canAddExposed: true, x: 1 }).success).toBe(false);
  });
});
