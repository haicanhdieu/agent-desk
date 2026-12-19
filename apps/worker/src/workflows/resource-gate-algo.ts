import type { AllocationLimits, ResourceVector, WaitReason } from '@agentdesk/contracts';

/**
 * The admission algorithm of the platform resource gate. Workflow code cannot import @agentdesk/core (it pulls in
 * node-only modules), so this file mirrors `admit`, `orderQueue` and `effectiveProjectNode` from
 * `packages/core/src/resources/`. A parity test (resource-gate.parity.test.ts) keeps the two in step.
 */

export type RunKind = 'new' | 'resume' | 'restart' | 'reopen';

export interface TenantNode {
  guaranteed: ResourceVector;
  maximum: ResourceVector;
  reserved: ResourceVector;
}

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
  /** True for a gate recorded before the reason order changed: the smallest full level is named first. */
  legacyReasonOrder?: boolean;
}

export interface QueueEntry {
  runId: string;
  orgId: string;
  projectId: string;
  vector: ResourceVector;
  seq: number;
  withinGuarantee: boolean;
}

const isZero = (v: ResourceVector): boolean => v.cpuMillicores === 0 && v.memoryMiB === 0;

const add = (a: ResourceVector, b: ResourceVector): ResourceVector => ({
  cpuMillicores: a.cpuMillicores + b.cpuMillicores,
  memoryMiB: a.memoryMiB + b.memoryMiB,
});

const fitsWithin = (used: ResourceVector, limit: ResourceVector): boolean =>
  used.cpuMillicores <= limit.cpuMillicores && used.memoryMiB <= limit.memoryMiB;

const exceedsMaximum = (vector: ResourceVector, maximum: ResourceVector): boolean =>
  (maximum.cpuMillicores > 0 && vector.cpuMillicores > maximum.cpuMillicores) ||
  (maximum.memoryMiB > 0 && vector.memoryMiB > maximum.memoryMiB);

const withinGuaranteeOf = (node: TenantNode, vector: ResourceVector): boolean =>
  fitsWithin(add(node.reserved, vector), node.guaranteed);

export function admit(input: AdmitInput): AdmissionVerdict {
  const { vector, kind, project, org, pool, lenderWaiting } = input;
  const within = withinGuaranteeOf(project, vector) && withinGuaranteeOf(org, vector);

  if (kind === 'restart' || kind === 'reopen') return { kind: 'grant', withinGuarantee: within };

  if (pool === null) return { kind: 'wait', reason: 'pool_unset' };
  if (isZero(org.maximum)) return { kind: 'wait', reason: 'no_allocation_org' };
  if (isZero(project.maximum)) return { kind: 'wait', reason: 'no_allocation_project' };

  if (
    exceedsMaximum(vector, project.maximum) ||
    exceedsMaximum(vector, org.maximum) ||
    exceedsMaximum(vector, pool.maximum)
  ) {
    return { kind: 'fail', code: 'run_exceeds_allocation' };
  }

  if (input.legacyReasonOrder === true) {
    if (!fitsWithin(add(project.reserved, vector), project.maximum)) return { kind: 'wait', reason: 'project_full' };
    if (!fitsWithin(add(org.reserved, vector), org.maximum)) return { kind: 'wait', reason: 'org_full' };
    if (!fitsWithin(add(pool.reserved, vector), pool.maximum)) return { kind: 'wait', reason: 'platform_full' };
  }
  // When several levels are full, the largest one is named: platform, then organization, then project.
  if (!fitsWithin(add(pool.reserved, vector), pool.maximum)) return { kind: 'wait', reason: 'platform_full' };
  if (!fitsWithin(add(org.reserved, vector), org.maximum)) return { kind: 'wait', reason: 'org_full' };
  if (!fitsWithin(add(project.reserved, vector), project.maximum)) return { kind: 'wait', reason: 'project_full' };

  if (!within && lenderWaiting) {
    return { kind: 'wait', reason: withinGuaranteeOf(org, vector) ? 'org_full' : 'platform_full' };
  }

  return { kind: 'grant', withinGuarantee: within };
}

export function orderQueue(entries: QueueEntry[]): QueueEntry[] {
  return [...entries].sort((a, b) => {
    if (a.withinGuarantee !== b.withinGuarantee) return a.withinGuarantee ? -1 : 1;
    if (a.seq !== b.seq) return a.seq - b.seq;
    return a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0;
  });
}

/** Mirrors `effectiveProjectNode`: a project with no row has guaranteed 0 and inherits the org's maximum. */
export function effectiveProjectNode(
  project: AllocationLimits | null,
  org: AllocationLimits,
  reserved: ResourceVector,
): TenantNode {
  const limits = project ?? {
    cpu: { guaranteed: 0, maximum: org.cpu.maximum },
    memory: { guaranteed: 0, maximum: org.memory.maximum },
  };
  return {
    guaranteed: { cpuMillicores: limits.cpu.guaranteed, memoryMiB: limits.memory.guaranteed },
    maximum: { cpuMillicores: limits.cpu.maximum, memoryMiB: limits.memory.maximum },
    reserved,
  };
}

const ZERO: ResourceVector = { cpuMillicores: 0, memoryMiB: 0 };
const ZERO_LIMITS: AllocationLimits = {
  cpu: { guaranteed: 0, maximum: 0 },
  memory: { guaranteed: 0, maximum: 0 },
};

export const projectKey = (orgId: string, projectId: string): string => `${orgId}/${projectId}`;

export interface Lease {
  runId: string;
  /** The workflow to signal `granted` to when it is not `run-{runId}` (a setup test). */
  workflowId?: string;
  orgId: string;
  projectId: string;
  vector: ResourceVector;
}

export interface Waiter {
  runId: string;
  /** The workflow to signal `granted` to when it is not `run-{runId}` (a setup test). */
  workflowId?: string;
  orgId: string;
  projectId: string;
  vector: ResourceVector;
  kind: RunKind;
  seq: number;
}

export interface GateSnapshot {
  /** The platform capacity; null when unset (every run waits as `pool_unset`). */
  pool: ResourceVector | null;
  orgLimits: Record<string, AllocationLimits>;
  /** Keyed by `projectKey(orgId, projectId)`; a missing key means the project inherits its org. */
  projectLimits: Record<string, AllocationLimits>;
  leases: Lease[];
  queue: Waiter[];
  /** True while replaying a gate recorded before the reason order changed (see `admit`). */
  legacyReasonOrder?: boolean;
}

export interface PassResult {
  /** Runs to grant, in grant order. */
  granted: string[];
  /** Runs that can never fit; removed from the queue. */
  failed: { runId: string; code: 'run_exceeds_allocation' }[];
  /** Runs that stay queued, with why. */
  waiting: { runId: string; reason: WaitReason }[];
}

const sum = (leases: Lease[], match: (l: Lease) => boolean): ResourceVector =>
  leases.filter(match).reduce((acc, l) => add(acc, l.vector), ZERO);

export function sumVectors(vectors: ResourceVector[]): ResourceVector {
  return vectors.reduce((acc, v) => add(acc, v), ZERO);
}

interface Nodes {
  project: TenantNode;
  org: TenantNode;
  pool: TenantNode | null;
}

function nodesFor(snap: GateSnapshot, leases: Lease[], orgId: string, projectId: string): Nodes {
  const orgLimits = snap.orgLimits[orgId] ?? ZERO_LIMITS;
  const org: TenantNode = {
    guaranteed: { cpuMillicores: orgLimits.cpu.guaranteed, memoryMiB: orgLimits.memory.guaranteed },
    maximum: { cpuMillicores: orgLimits.cpu.maximum, memoryMiB: orgLimits.memory.maximum },
    reserved: sum(leases, (l) => l.orgId === orgId),
  };
  const project = effectiveProjectNode(
    snap.projectLimits[projectKey(orgId, projectId)] ?? null,
    orgLimits,
    sum(leases, (l) => l.orgId === orgId && l.projectId === projectId),
  );
  const pool: TenantNode | null =
    snap.pool === null
      ? null
      : {
          guaranteed: sumVectors(
            Object.values(snap.orgLimits).map((l) => ({
              cpuMillicores: l.cpu.guaranteed,
              memoryMiB: l.memory.guaranteed,
            })),
          ),
          maximum: snap.pool,
          reserved: sum(leases, () => true),
        };
  return { project, org, pool };
}

/**
 * One scheduling pass over the queue. Pure: reserves each grant against a copy of the leases and re-evaluates until
 * nothing more fits. A run inside its guarantee goes first, then the oldest; a run that does not fit never blocks a
 * later one that does. A borrowed grant is held back while a run of another tenant waits inside its guarantee.
 */
export function runPass(snap: GateSnapshot): PassResult {
  const leases = [...snap.leases];
  let queue = [...snap.queue];
  const granted: string[] = [];
  const failed: PassResult['failed'] = [];
  let waiting: PassResult['waiting'];

  for (;;) {
    const entries: QueueEntry[] = queue.map((w) => {
      const n = nodesFor(snap, leases, w.orgId, w.projectId);
      return {
        runId: w.runId,
        orgId: w.orgId,
        projectId: w.projectId,
        vector: w.vector,
        seq: w.seq,
        withinGuarantee: withinGuaranteeOf(n.project, w.vector) && withinGuaranteeOf(n.org, w.vector),
      };
    });
    const ordered = orderQueue(entries);
    const byRun = new Map(queue.map((w) => [w.runId, w]));
    waiting = [];
    let progressed = false;

    for (const entry of ordered) {
      const w = byRun.get(entry.runId);
      if (w === undefined) continue;
      const n = nodesFor(snap, leases, w.orgId, w.projectId);
      // A lender waits when another tenant's run is queued and would sit inside its own guarantee.
      const lenderWaiting = ordered.some(
        (o) =>
          o.runId !== entry.runId && o.withinGuarantee && (o.orgId !== entry.orgId || o.projectId !== entry.projectId),
      );
      const verdict = admit({
        vector: w.vector,
        kind: w.kind,
        ...n,
        lenderWaiting,
        legacyReasonOrder: snap.legacyReasonOrder,
      });
      if (verdict.kind === 'grant') {
        leases.push({ runId: w.runId, orgId: w.orgId, projectId: w.projectId, vector: w.vector });
        granted.push(w.runId);
        queue = queue.filter((q) => q.runId !== w.runId);
        progressed = true;
        break;
      }
      if (verdict.kind === 'fail') {
        failed.push({ runId: w.runId, code: verdict.code });
        queue = queue.filter((q) => q.runId !== w.runId);
        progressed = true;
        break;
      }
      waiting.push({ runId: w.runId, reason: verdict.reason });
    }
    if (!progressed) break;
  }
  return { granted, failed, waiting };
}

/** Payload of the `requestSlot` signal to the resource gate (mirrors `RequestSlotPayload` in core). */
export interface RequestSlotPayload {
  runId: string;
  /** The workflow to signal `granted` to when it is not `run-{runId}` (a setup test). */
  workflowId?: string;
  orgId: string;
  projectId: string;
  vector: ResourceVector;
  kind: RunKind;
}

/**
 * Limits the requesting activity read from the database. The gate adopts the pool as given and a tenant's limits when it
 * has none yet or when the seed's version (the newest `updated_at`, epoch ms) is newer than the one it holds, so a
 * stale seed never overwrites a newer `setAllocation` and a lost `setAllocation` is healed by the next request.
 */
export interface GateSeed {
  pool: ResourceVector | null;
  org: AllocationLimits | null;
  project: AllocationLimits | null;
  /** Version of `org` / `project`; absent means unknown (the limits only fill a gap). */
  orgVersion?: number;
  projectVersion?: number;
}

/** Payload of the `setAllocation` signal (mirrors `SetAllocationPayload` in core). */
export interface SetAllocationPayload {
  orgId: string;
  projectId: string | null;
  limits: AllocationLimits;
  /** The saved rows' newest `updated_at` (epoch ms); a signal older than the limits the gate holds is dropped. */
  version?: number;
}

/** Leases of runs that still hold capacity, sent to a gate that started empty. Never triggers a `granted`. */
export interface RestoreLeasesPayload {
  leases: Lease[];
}

/** Whether seeded limits replace what the gate holds: only a gap, or a strictly newer known version. */
export function seedReplaces(held: AllocationLimits | undefined, heldVersion: number | undefined, version?: number) {
  if (held === undefined) return true;
  return version !== undefined && (heldVersion === undefined || version > heldVersion);
}

/** Whether a `setAllocation` replaces what the gate holds: unless it is known to be older. */
export function signalReplaces(heldVersion: number | undefined, version?: number): boolean {
  return heldVersion === undefined || version === undefined || version >= heldVersion;
}

export interface GateTotals {
  poolReserved: ResourceVector;
  byOrg: Record<string, ResourceVector>;
}
