import type {
  OrgResources,
  PlatformOrgAllocationRow,
  PlatformResourcePool,
  ProjectAllocationRow,
  ProjectResources,
} from '@agentdesk/contracts';
import { ids } from './ids';

// Fixtures of the resource allocation screens. CPU is in millicores and memory in MiB, as the API sends them; the boards
// show cores and GB. Parsed with the contracts schemas by mocks/resources.test.ts.

const CORE = 1000;
const GB = 1024;
const uuid = (n: number) => `b9000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const dim = (guaranteed: number, maximum: number, reserved: number | null) => ({
  guaranteed,
  maximum,
  reserved,
  borrowed: reserved === null ? null : Math.max(0, reserved - guaranteed),
  available: reserved === null ? null : Math.max(0, maximum - reserved),
});

const limits = (cg: number, cm: number, mg: number, mm: number) => ({
  cpu: { guaranteed: cg * CORE, maximum: cm * CORE },
  memory: { guaranteed: mg * GB, maximum: mm * GB },
});
const ZERO = limits(0, 0, 0, 0);
const used = (cpu: number, memory: number) => ({ cpu: cpu * CORE, memory: memory * GB });

// The platform pool: 64 CPU and 256 GB, of which the five organizations are guaranteed 36 CPU and 144 GB.
const poolDim = (maximum: number | null, reserved: number, guaranteed: number, borrowed: number) => ({
  guaranteed,
  maximum,
  reserved,
  borrowed,
  available: maximum === null ? null : Math.max(0, maximum - reserved),
});

export const resourcePoolFixtures = {
  ready: {
    figures: {
      cpu: poolDim(64 * CORE, 28 * CORE, 36 * CORE, 2 * CORE),
      memory: poolDim(256 * GB, 112 * GB, 144 * GB, 8 * GB),
    },
    overAllocated: false,
  },
  /** The operator has not set the total: no Maximum, so nothing can be guaranteed. */
  unset: {
    figures: {
      cpu: poolDim(null, 0, 0, 0),
      memory: poolDim(null, 0, 0, 0),
    },
    overAllocated: false,
  },
  /** The total was lowered below the guarantees: 36 CPU and 144 GB are given out of 32 CPU and 128 GB. */
  overAllocated: {
    figures: {
      cpu: poolDim(32 * CORE, 28 * CORE, 36 * CORE, 2 * CORE),
      memory: poolDim(128 * GB, 112 * GB, 144 * GB, 8 * GB),
    },
    overAllocated: true,
  },
} satisfies Record<string, PlatformResourcePool>;

const platformRow = (
  n: number,
  orgName: string,
  value: PlatformOrgAllocationRow['limits'],
  reserved: PlatformOrgAllocationRow['reserved'],
  borrowed: PlatformOrgAllocationRow['borrowed'],
): PlatformOrgAllocationRow => ({ orgId: uuid(n), orgName, version: n, limits: value, reserved, borrowed });

const platformRows: PlatformOrgAllocationRow[] = [
  platformRow(1, 'Harbor Labs', limits(16, 24, 64, 96), used(18, 72), used(2, 8)),
  platformRow(2, 'Northwind Analytics', limits(12, 24, 48, 96), used(8, 32), used(0, 0)),
  platformRow(
    3,
    'Riverside Municipal Water and Power Utilities Digital Services',
    limits(8, 16, 32, 64),
    used(2, 8),
    used(0, 0),
  ),
  platformRow(4, 'Acme Rockets', ZERO, used(0, 0), used(0, 0)),
  platformRow(5, 'Bluefin Health', ZERO, used(0, 0), used(0, 0)),
];

export const platformAllocationFixtures = {
  rows: platformRows,
  /** Every organization is new: 0 and 0 and nothing running. */
  noLimits: platformRows.map((r) => ({ ...r, limits: ZERO, reserved: used(0, 0), borrowed: used(0, 0) })),
  /** The gate cannot be read: the figures are null (HTTP 200). */
  nullReserved: platformRows.map((r) => ({ ...r, reserved: null, borrowed: null })),
} satisfies Record<string, PlatformOrgAllocationRow[]>;

/** The signed-in org (Harbor Labs): guaranteed 16 CPU and 64 GB, maximum 24 CPU and 96 GB. */
export const orgResourceFixtures = {
  ready: { cpu: dim(16 * CORE, 24 * CORE, 18 * CORE), memory: dim(64 * GB, 96 * GB, 72 * GB), platformUnset: false },
  /** A new org: 0 and 0. */
  empty: { cpu: dim(0, 0, 0), memory: dim(0, 0, 0), platformUnset: false },
  /** Running now has reached the maximum: nothing is available. */
  atCapacity: {
    cpu: dim(16 * CORE, 18 * CORE, 18 * CORE),
    memory: dim(64 * GB, 72 * GB, 72 * GB),
    platformUnset: false,
  },
  /** The limits were lowered below what is running. */
  overReserved: {
    cpu: dim(12 * CORE, 16 * CORE, 18 * CORE),
    memory: dim(48 * GB, 64 * GB, 72 * GB),
    platformUnset: false,
  },
  nullReserved: { cpu: dim(16 * CORE, 24 * CORE, null), memory: dim(64 * GB, 96 * GB, null), platformUnset: false },
  /** The operator has not set the platform total (the pool numbers are never sent to org users). */
  platformUnset: { cpu: dim(0, 0, 0), memory: dim(0, 0, 0), platformUnset: true },
} satisfies Record<string, OrgResources>;

const projectRow = (
  projectId: string,
  projectName: string,
  value: ProjectAllocationRow['limits'],
  reserved: ProjectAllocationRow['figures']['reserved'],
  borrowed: ProjectAllocationRow['figures']['borrowed'],
): ProjectAllocationRow => ({ projectId, projectName, limits: value, figures: { reserved, borrowed } });

const projectRows: ProjectAllocationRow[] = [
  projectRow(ids.project.invoicerApi, 'invoicer-api', limits(8, 8, 32, 32), used(8, 32), used(0, 0)),
  projectRow(ids.project.invoicerWeb, 'invoicer-web', limits(2, 12, 8, 48), used(8, 32), used(6, 24)),
  projectRow(ids.project.docsSite, 'docs-site', limits(0, 4, 0, 16), used(2, 8), used(2, 8)),
  projectRow(ids.project.billingJobs, 'billing-jobs', ZERO, used(0, 0), used(0, 0)),
];

export const projectAllocationFixtures = {
  rows: projectRows,
  noLimits: projectRows.map((r) => ({ ...r, limits: ZERO, figures: { reserved: used(0, 0), borrowed: used(0, 0) } })),
  nullReserved: projectRows.map((r) => ({ ...r, figures: { reserved: null, borrowed: null } })),
} satisfies Record<string, ProjectAllocationRow[]>;

/** The first project (invoicer-api): the usage its Limits tab shows. */
export const projectResourceFixtures = {
  ready: { cpu: dim(8 * CORE, 8 * CORE, 8 * CORE), memory: dim(32 * GB, 32 * GB, 32 * GB), platformUnset: false },
  empty: { cpu: dim(0, 0, 0), memory: dim(0, 0, 0), platformUnset: false },
  nullReserved: { cpu: dim(8 * CORE, 8 * CORE, null), memory: dim(32 * GB, 32 * GB, null), platformUnset: false },
  /** The operator has not set the platform total. */
  platformUnset: { cpu: dim(0, 0, 0), memory: dim(0, 0, 0), platformUnset: true },
} satisfies Record<string, ProjectResources>;
