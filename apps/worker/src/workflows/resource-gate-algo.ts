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
  /** Over-run runs asked to give up their capacity: yielded run id to the waiter it yielded for. */
  yielded?: Record<string, string>;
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

/** Whether this waiter is a yielded run whose requeue must wait: the run it yielded for is still queued. */
const heldBack = (snap: GateSnapshot, queue: Waiter[], runId: string): boolean => {
  const forRunId = snap.yielded?.[runId];
  return forRunId !== undefined && queue.some((q) => q.runId === forRunId);
};

/** Why a held-back requeue waits: the level that is full once the run it yielded for is counted in. */
function heldReason(snap: GateSnapshot, leases: Lease[], queue: Waiter[], w: Waiter): WaitReason {
  const first = queue.find((q) => q.runId === snap.yielded?.[w.runId]);
  const reserved = first === undefined ? leases : [...leases, first];
  const verdict = admit({
    vector: w.vector,
    kind: 'new',
    ...nodesFor(snap, reserved, w.orgId, w.projectId),
    lenderWaiting: false,
  });
  return verdict.kind === 'wait' ? verdict.reason : 'platform_full';
}

function queueEntries(snap: GateSnapshot, leases: Lease[], queue: Waiter[]): QueueEntry[] {
  return queue.map((w) => {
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
}

/** A lender waits when another tenant's run is queued and would sit inside its own guarantee. */
const lenderWaitingFor = (entry: QueueEntry, others: QueueEntry[]): boolean =>
  others.some(
    (o) => o.runId !== entry.runId && o.withinGuarantee && (o.orgId !== entry.orgId || o.projectId !== entry.projectId),
  );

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
    const ordered = orderQueue(queueEntries(snap, leases, queue));
    const eligible = ordered.filter((e) => !heldBack(snap, queue, e.runId));
    const byRun = new Map(queue.map((w) => [w.runId, w]));
    waiting = [];
    let progressed = false;

    for (const entry of ordered) {
      const w = byRun.get(entry.runId);
      if (w === undefined) continue;
      if (heldBack(snap, queue, w.runId)) {
        waiting.push({ runId: w.runId, reason: heldReason(snap, leases, queue, w) });
        continue;
      }
      const n = nodesFor(snap, leases, w.orgId, w.projectId);
      const lenderWaiting = lenderWaitingFor(entry, eligible);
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

export interface Yield {
  runId: string;
  forRunId: string;
}

const CAPACITY_REASONS: readonly WaitReason[] = ['platform_full', 'org_full', 'project_full'];

/** Whether `lease` holds capacity at a level that is too full for `w`. */
function sharesFullLevel(snap: GateSnapshot, leases: Lease[], w: Waiter, lease: Lease): boolean {
  const n = nodesFor(snap, leases, w.orgId, w.projectId);
  const full = (node: TenantNode | null) => node !== null && !fitsWithin(add(node.reserved, w.vector), node.maximum);
  if (full(n.pool)) return true;
  if (lease.orgId !== w.orgId) return false;
  return full(n.org) || (full(n.project) && lease.projectId === w.projectId);
}

/**
 * The over-run runs (`over`: run id to the time it went over) to stop so that queued runs blocked on capacity fit, in
 * queue order. A waiter takes the most recently over-run leases that share a full level, and none when all of them
 * would not fit it. Leases already asked to yield (`yielded`) count as freed, and each waiter that fits keeps its
 * capacity reserved from the ones behind it. A waiter that was itself asked to yield (`askedAt`: run id to when) takes
 * only runs that hit a time limit after that (`latestHit`: run id to the last limit it passed, else when it went over).
 */
export function pickYields(
  snap: GateSnapshot,
  over: Record<string, number>,
  yielded: Record<string, string>,
  askedAt: Record<string, number> = {},
  latestHit: Record<string, number> = {},
): Yield[] {
  const view = { ...snap, yielded };
  let leases = snap.leases.filter((l) => yielded[l.runId] === undefined);
  const byRun = new Map(snap.queue.map((w) => [w.runId, w]));
  let pending = orderQueue(queueEntries(snap, leases, snap.queue)).filter((e) => !heldBack(view, snap.queue, e.runId));
  const picks: Yield[] = [];

  for (const entry of [...pending]) {
    const w = byRun.get(entry.runId);
    if (w === undefined) continue;
    const lenderWaiting = lenderWaitingFor(entry, pending);
    const verdictWith = (held: Lease[]) =>
      admit({ vector: w.vector, kind: w.kind, ...nodesFor(snap, held, w.orgId, w.projectId), lenderWaiting });
    const fits = (held: Lease[]) => verdictWith(held).kind === 'grant';
    const verdict = verdictWith(leases);
    let rest = leases;

    if (verdict.kind !== 'grant') {
      if (verdict.kind !== 'wait' || !CAPACITY_REASONS.includes(verdict.reason)) continue;
      const newestFirst = leases
        .flatMap((l) => {
          const since = over[l.runId];
          return since === undefined || (latestHit[l.runId] ?? since) <= (askedAt[w.runId] ?? -Infinity)
            ? []
            : [{ lease: l, since }];
        })
        .sort((a, b) => b.since - a.since || (a.lease.runId < b.lease.runId ? -1 : 1));
      let chosen: Lease[] = [];
      for (const { lease } of newestFirst) {
        if (fits(rest)) break;
        if (!sharesFullLevel(snap, rest, w, lease)) continue;
        rest = rest.filter((l) => l !== lease);
        chosen.push(lease);
      }
      if (!fits(rest)) continue;
      // A later pick can make an earlier one needless (one lease frees two full levels): give those back, oldest first.
      for (const lease of [...chosen].reverse()) {
        if (!fits([...rest, lease])) continue;
        rest = [...rest, lease];
        chosen = chosen.filter((c) => c !== lease);
      }
      picks.push(...chosen.map((c) => ({ runId: c.runId, forRunId: w.runId })));
    }

    leases = [...rest, { runId: w.runId, orgId: w.orgId, projectId: w.projectId, vector: w.vector }];
    pending = pending.filter((e) => e.runId !== entry.runId);
  }
  return picks;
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
