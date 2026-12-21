import { z } from 'zod';
import { Id } from './common';
import { pageOf } from './page';

const Quantity = z.number().int().min(0);

/** CPU in millicores and memory in MiB: the two managed quantities (disk is not part of the vector). */
export const ResourceVectorSchema = z.object({ cpuMillicores: Quantity, memoryMiB: Quantity });
export type ResourceVector = z.infer<typeof ResourceVectorSchema>;

/** A runner size: what one run reserves and what its pod limits are. At least 1 millicore and 1 MiB. */
export const RunnerSizeSchema = z.object({
  cpuMillicores: z.number().int().min(1),
  memoryMiB: z.number().int().min(1),
});
export type RunnerSize = z.infer<typeof RunnerSizeSchema>;

export const DimensionLimitSchema = z.object({ guaranteed: Quantity, maximum: Quantity });
export type DimensionLimit = z.infer<typeof DimensionLimitSchema>;

export const AllocationLimitsSchema = z.object({ cpu: DimensionLimitSchema, memory: DimensionLimitSchema });
export type AllocationLimits = z.infer<typeof AllocationLimitsSchema>;

/** `reserved`, `borrowed` and `available` are null when the live figures cannot be read (the gate is unreadable). */
export const DimensionFiguresSchema = z.object({
  guaranteed: Quantity,
  maximum: Quantity,
  reserved: Quantity.nullable(),
  borrowed: Quantity.nullable(),
  available: Quantity.nullable(),
});
export type DimensionFigures = z.infer<typeof DimensionFiguresSchema>;

export const ResourceFiguresSchema = z.object({ cpu: DimensionFiguresSchema, memory: DimensionFiguresSchema });
export type ResourceFigures = z.infer<typeof ResourceFiguresSchema>;

/** Why a queued run waits or is blocked. */
export const WaitReasonSchema = z.enum([
  'project_full',
  'org_full',
  'platform_full',
  'no_allocation_project',
  'no_allocation_org',
  'pool_unset',
  'broker_unavailable',
]);
export type WaitReason = z.infer<typeof WaitReasonSchema>;

/** Problem codes of a 409 from the allocation and runner size routes. */
export const RESOURCE_CONFLICT_CODES = [
  'stale_version',
  'maximum_below_guaranteed',
  'over_parent_maximum',
  'over_parent_guarantee',
  'pool_unset',
  'not_reducing',
  'runner_over_maximum',
] as const;
export const ResourceConflictCodeSchema = z.enum(RESOURCE_CONFLICT_CODES);
export type ResourceConflictCode = z.infer<typeof ResourceConflictCodeSchema>;

const CpuMemoryNumbers = z.object({ cpu: Quantity, memory: Quantity });

// Platform

export const PlatformOrgAllocationRowSchema = z.object({
  orgId: Id,
  orgName: z.string(),
  version: z.number().int().min(0),
  limits: AllocationLimitsSchema,
  /** null when the gate cannot be read (HTTP 200, never 5xx). */
  reserved: CpuMemoryNumbers.nullable(),
  borrowed: CpuMemoryNumbers.nullable(),
});
export type PlatformOrgAllocationRow = z.infer<typeof PlatformOrgAllocationRowSchema>;

export const PlatformResourceAllocationsResponse = pageOf(PlatformOrgAllocationRowSchema);
export type PlatformResourceAllocationsResponse = z.infer<typeof PlatformResourceAllocationsResponse>;

export const PutPlatformResourceAllocationsRequest = z.object({
  rows: z.array(z.object({ orgId: Id, version: z.number().int().min(0), limits: AllocationLimitsSchema })).min(1),
});
export type PutPlatformResourceAllocationsRequest = z.infer<typeof PutPlatformResourceAllocationsRequest>;

const PoolDimensionFiguresSchema = DimensionFiguresSchema.extend({
  /** The env total; null when it is not set. */
  maximum: Quantity.nullable(),
});

export const PlatformResourcePoolSchema = z.object({
  figures: z.object({ cpu: PoolDimensionFiguresSchema, memory: PoolDimensionFiguresSchema }),
  overAllocated: z.boolean(),
});
export type PlatformResourcePool = z.infer<typeof PlatformResourcePoolSchema>;

// Org and project

export const OrgResourcesSchema = ResourceFiguresSchema.extend({ platformUnset: z.boolean() });
export type OrgResources = z.infer<typeof OrgResourcesSchema>;

export const ProjectAllocationRowSchema = z.object({
  projectId: Id,
  projectName: z.string(),
  limits: AllocationLimitsSchema,
  figures: z.object({ reserved: CpuMemoryNumbers.nullable(), borrowed: CpuMemoryNumbers.nullable() }),
});
export type ProjectAllocationRow = z.infer<typeof ProjectAllocationRowSchema>;

export const OrgResourceAllocationsResponse = z.array(ProjectAllocationRowSchema);
export type OrgResourceAllocationsResponse = z.infer<typeof OrgResourceAllocationsResponse>;

export const PutOrgResourceAllocationsRequest = z.object({
  rows: z.array(z.object({ projectId: Id, limits: AllocationLimitsSchema })).min(1),
});
export type PutOrgResourceAllocationsRequest = z.infer<typeof PutOrgResourceAllocationsRequest>;

export const ProjectResourcesSchema = ResourceFiguresSchema.extend({ platformUnset: z.boolean() });
export type ProjectResources = z.infer<typeof ProjectResourcesSchema>;
