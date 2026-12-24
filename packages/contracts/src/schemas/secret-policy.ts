import { z } from 'zod';
import { Timestamp } from './common';

export const ExposedSecretPolicy = z.enum(['allowed', 'owner_only', 'forbidden']);
export type ExposedSecretPolicy = z.infer<typeof ExposedSecretPolicy>;

const policyField = z.enum(['allowed', 'owner_only', 'forbidden'], { error: 'Pick Allowed, Owner only or Forbidden.' });

/** The org's rule for Exposed secrets; no row means `allowed`, with null audit fields. */
export const SecretPolicyDto = z.strictObject({
  policy: ExposedSecretPolicy,
  updatedAt: Timestamp.nullable(),
  updatedBy: z.string().nullable(),
});
export type SecretPolicyDto = z.infer<typeof SecretPolicyDto>;

export const PutSecretPolicyRequest = z.strictObject({ policy: policyField });
export type PutSecretPolicyRequest = z.infer<typeof PutSecretPolicyRequest>;

/** The policy as it applies to the caller on one project. */
export const ProjectSecretPolicyDto = z.strictObject({
  policy: ExposedSecretPolicy,
  canAddExposed: z.boolean(),
});
export type ProjectSecretPolicyDto = z.infer<typeof ProjectSecretPolicyDto>;
