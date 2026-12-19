import type {
  AllocationLimits,
  ResourceConflictCode,
  ResourceFigures,
  ResourceVector,
  RunnerSize,
  WaitReason,
} from '@agentdesk/contracts';

export type { ResourceVector, ResourceFigures, WaitReason };

export type Level = 'project' | 'org' | 'platform';

/** One tenant level as the gate sees it: its guarantee, its ceiling and what it has reserved now. */
export interface TenantNode {
  guaranteed: ResourceVector;
  maximum: ResourceVector;
  reserved: ResourceVector;
}

/** `restart` and `reopen` are exempt from waiting; `new` and `resume` are not. */
export type RunKind = 'new' | 'resume' | 'restart' | 'reopen';

export type AdmissionVerdict =
  | { kind: 'grant'; withinGuarantee: boolean }
  | { kind: 'wait'; reason: WaitReason }
  | { kind: 'fail'; code: 'run_exceeds_allocation' };

export interface AdmitInput {
  vector: ResourceVector;
  kind: RunKind;
  project: TenantNode;
  org: TenantNode;
  pool: TenantNode | null;
  lenderWaiting: boolean;
}

export interface QueueEntry {
  runId: string;
  orgId: string;
  projectId: string;
  vector: ResourceVector;
  seq: number;
  withinGuarantee: boolean;
}

/** Payload of the `requestSlot` signal to the resource gate. */
export interface RequestSlotPayload {
  runId: string;
  /** The workflow to signal `granted` to when it is not `run-{runId}` (a setup test). */
  workflowId?: string;
  orgId: string;
  projectId: string;
  vector: ResourceVector;
  kind: RunKind;
}

/** Payload of the `setAllocation` signal to the resource gate: a tenant's new limits. */
export interface SetAllocationPayload {
  orgId: string;
  projectId: string | null;
  limits: AllocationLimits;
  /** The saved rows' newest `updated_at` (epoch ms); the gate drops a signal older than the limits it holds. */
  version?: number;
}

export interface GateTotals {
  poolReserved: ResourceVector;
  byOrg: Record<string, ResourceVector>;
}

export interface DerivedConcurrencyInput {
  runner: ResourceVector;
  projectMax: ResourceVector;
  orgMax: ResourceVector;
  poolMax: ResourceVector | null;
}

export interface FiguresInput {
  limits: AllocationLimits;
  reserved: ResourceVector | null;
}

/** A row of a bulk save as the validators see it. `parentId` is the org id for a project row, null for an org row. */
export interface AllocationRowInput {
  rowId: string;
  parentId: string | null;
  limits: AllocationLimits;
  /** Version the editor loaded; compared with `currentVersion` when both are set. */
  version?: number;
  currentVersion?: number;
}

export interface AllocationValidationError {
  rowId: string;
  field: string;
  /** A contract conflict code, or one of the two the API maps itself: a zero runner size and a row of another parent. */
  code: ResourceConflictCode | 'runner_zero' | 'unknown_parent';
}

export interface ValidateOrgAllocationsInput {
  /** Rows being saved (org level). */
  rows: AllocationRowInput[];
  /** Every org's current limits, edited or not, so sums count all orgs. */
  current: AllocationRowInput[];
  pool: ResourceVector | null;
}

export interface ValidateProjectAllocationsInput {
  orgId: string;
  org: AllocationLimits;
  rows: AllocationRowInput[];
  /** Every project of the org, edited or not. */
  current: AllocationRowInput[];
}

export interface ValidateRunnerSizeInput {
  runner: RunnerSize;
  projectMax: ResourceVector;
}

export interface EffectiveProjectNodeInput {
  project: AllocationLimits | null;
  org: AllocationLimits;
  reserved: ResourceVector;
}
