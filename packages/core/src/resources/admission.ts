import type { AdmissionVerdict, AdmitInput, QueueEntry, ResourceVector, TenantNode } from './types';

const isZero = (v: ResourceVector): boolean => v.cpuMillicores === 0 && v.memoryMiB === 0;

const add = (a: ResourceVector, b: ResourceVector): ResourceVector => ({
  cpuMillicores: a.cpuMillicores + b.cpuMillicores,
  memoryMiB: a.memoryMiB + b.memoryMiB,
});

const fitsWithin = (used: ResourceVector, limit: ResourceVector): boolean =>
  used.cpuMillicores <= limit.cpuMillicores && used.memoryMiB <= limit.memoryMiB;

/** True when, in some dimension, the maximum is above 0 and the vector is larger than it. */
const exceedsMaximum = (vector: ResourceVector, maximum: ResourceVector): boolean =>
  (maximum.cpuMillicores > 0 && vector.cpuMillicores > maximum.cpuMillicores) ||
  (maximum.memoryMiB > 0 && vector.memoryMiB > maximum.memoryMiB);

const withinGuaranteeOf = (node: TenantNode, vector: ResourceVector): boolean =>
  fitsWithin(add(node.reserved, vector), node.guaranteed);

/**
 * Decide what the gate does with one request. Pure: no clock, no I/O.
 * Order: exempt kinds, blocked (platform, org, project), too large, full level (largest first), lender protection.
 * Disk is not part of the vector.
 */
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

  // When several levels are full, the largest one is named: platform, then organization, then project.
  if (!fitsWithin(add(pool.reserved, vector), pool.maximum)) return { kind: 'wait', reason: 'platform_full' };
  if (!fitsWithin(add(org.reserved, vector), org.maximum)) return { kind: 'wait', reason: 'org_full' };
  if (!fitsWithin(add(project.reserved, vector), project.maximum)) return { kind: 'wait', reason: 'project_full' };

  if (!within && lenderWaiting) {
    // The level that would lend is the one named: other orgs when the org borrows, sibling projects otherwise.
    return { kind: 'wait', reason: withinGuaranteeOf(org, vector) ? 'org_full' : 'platform_full' };
  }

  return { kind: 'grant', withinGuarantee: within };
}

/** Runs inside their guarantee first, then the rest; oldest first (seq, then run id for a total order). */
export function orderQueue(entries: QueueEntry[]): QueueEntry[] {
  return [...entries].sort((a, b) => {
    if (a.withinGuarantee !== b.withinGuarantee) return a.withinGuarantee ? -1 : 1;
    if (a.seq !== b.seq) return a.seq - b.seq;
    return a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0;
  });
}
