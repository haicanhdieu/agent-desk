import { describe, expect, it } from 'vitest';
import {
  AllocationLimitsSchema,
  DimensionFiguresSchema,
  OrgResourcesSchema,
  PlatformOrgAllocationRowSchema,
  PlatformResourceAllocationsResponse,
  PlatformResourcePoolSchema,
  ProjectAllocationRowSchema,
  ProjectResourcesSchema,
  PutOrgResourceAllocationsRequest,
  PutPlatformResourceAllocationsRequest,
  ResourceVectorSchema,
  RESOURCE_CONFLICT_CODES,
  WaitReasonSchema,
} from './resources';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const PROJECT = '00000000-0000-4000-8000-0000000000b1';
const limits = {
  cpu: { guaranteed: 1000, maximum: 2000 },
  memory: { guaranteed: 1024, maximum: 4096 },
};
const figures = { guaranteed: 1000, maximum: 2000, reserved: 500, borrowed: 0, available: 1500 };

describe('resource vector and limits', () => {
  it('rejects negative or fractional values', () => {
    expect(ResourceVectorSchema.safeParse({ cpuMillicores: 500, memoryMiB: 512 }).success).toBe(true);
    expect(ResourceVectorSchema.safeParse({ cpuMillicores: 0, memoryMiB: 0 }).success).toBe(true);
    expect(ResourceVectorSchema.safeParse({ cpuMillicores: -1, memoryMiB: 512 }).success).toBe(false);
    expect(ResourceVectorSchema.safeParse({ cpuMillicores: 500.5, memoryMiB: 512 }).success).toBe(false);
    expect(ResourceVectorSchema.safeParse({ cpuMillicores: 500, memoryMiB: -1 }).success).toBe(false);
    expect(ResourceVectorSchema.safeParse({ cpuMillicores: 500, memoryMiB: 0.5 }).success).toBe(false);
    const bad = { cpu: { guaranteed: -1, maximum: 10 }, memory: limits.memory };
    expect(AllocationLimitsSchema.safeParse(bad).success).toBe(false);
    expect(AllocationLimitsSchema.safeParse(limits).success).toBe(true);
  });

  it('allows null reserved, borrowed and available in figures when the gate is unreadable', () => {
    expect(DimensionFiguresSchema.safeParse(figures).success).toBe(true);
    expect(
      DimensionFiguresSchema.safeParse({ ...figures, reserved: null, borrowed: null, available: null }).success,
    ).toBe(true);
    expect(DimensionFiguresSchema.safeParse({ ...figures, guaranteed: null }).success).toBe(false);
  });

  it('names every wait reason', () => {
    expect(WaitReasonSchema.options).toEqual([
      'project_full',
      'org_full',
      'platform_full',
      'no_allocation_project',
      'no_allocation_org',
      'pool_unset',
      'broker_unavailable',
    ]);
  });

  it('names every 409 problem code', () => {
    expect(RESOURCE_CONFLICT_CODES).toEqual([
      'stale_version',
      'maximum_below_guaranteed',
      'over_parent_maximum',
      'over_parent_guarantee',
      'pool_unset',
      'not_reducing',
      'runner_over_maximum',
    ]);
  });
});

describe('platform allocation contracts', () => {
  const row = {
    orgId: ORG,
    orgName: 'Acme',
    version: 3,
    limits,
    reserved: { cpu: 500, memory: 256 },
    borrowed: { cpu: 0, memory: 0 },
  };

  it('parses an org row, with reserved and borrowed null when the gate cannot be read', () => {
    expect(PlatformOrgAllocationRowSchema.safeParse(row).success).toBe(true);
    expect(PlatformOrgAllocationRowSchema.safeParse({ ...row, reserved: null, borrowed: null }).success).toBe(true);
  });

  it('pages the rows', () => {
    expect(
      PlatformResourceAllocationsResponse.safeParse({ items: [row], page: 1, pageSize: 50, total: 1 }).success,
    ).toBe(true);
  });

  it('bulk request needs at least one row', () => {
    expect(PutPlatformResourceAllocationsRequest.safeParse({ rows: [] }).success).toBe(false);
    expect(
      PutPlatformResourceAllocationsRequest.safeParse({ rows: [{ orgId: ORG, version: 1, limits }] }).success,
    ).toBe(true);
    expect(PutPlatformResourceAllocationsRequest.safeParse({ rows: [{ orgId: ORG, limits }] }).success).toBe(false);
  });

  it('pool figures allow a null maximum when the env total is unset', () => {
    const cpu = { ...figures, maximum: null };
    expect(
      PlatformResourcePoolSchema.safeParse({ figures: { cpu, memory: figures }, overAllocated: false }).success,
    ).toBe(true);
  });
});

describe('org and project allocation contracts', () => {
  it('parses a project allocation row', () => {
    expect(
      ProjectAllocationRowSchema.safeParse({
        projectId: PROJECT,
        projectName: 'api',
        limits,
        figures: { reserved: { cpu: 0, memory: 0 }, borrowed: { cpu: 0, memory: 0 } },
      }).success,
    ).toBe(true);
  });

  it('org bulk request needs at least one row', () => {
    expect(PutOrgResourceAllocationsRequest.safeParse({ rows: [] }).success).toBe(false);
    expect(PutOrgResourceAllocationsRequest.safeParse({ rows: [{ projectId: PROJECT, limits }] }).success).toBe(true);
  });

  it('org and project resources share the figures shape', () => {
    const both = { cpu: figures, memory: figures, platformUnset: false };
    expect(OrgResourcesSchema.safeParse(both).success).toBe(true);
    expect(ProjectResourcesSchema.safeParse(both).success).toBe(true);
    expect(ProjectResourcesSchema.safeParse({ cpu: figures, platformUnset: false }).success).toBe(false);
  });

  it('org and project resources need platformUnset as a boolean', () => {
    const base = { cpu: figures, memory: figures };
    for (const schema of [OrgResourcesSchema, ProjectResourcesSchema]) {
      expect(schema.safeParse(base).success).toBe(false);
      expect(schema.safeParse({ ...base, platformUnset: 'no' }).success).toBe(false);
      expect(schema.safeParse({ ...base, platformUnset: true }).success).toBe(true);
    }
  });
});
