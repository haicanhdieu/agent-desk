import {
  condition,
  continueAsNew,
  getExternalWorkflowHandle,
  patched,
  proxyActivities,
  setHandler,
  workflowInfo,
} from '@temporalio/workflow';
import type { Activities } from '../activities/types';
import { ACTIVITY_RETRY, CLUSTER_RETRY } from './retry';
import type { AllocationLimits, ResourceVector, WaitReason } from '@agentdesk/contracts';
import {
  gateTotals,
  granted,
  releaseSlot,
  requestResourceSlot,
  resourceGateState,
  restoreLeases,
  setAllocation,
  slotOvertime,
  waitReasonChanged,
  yieldSettled,
  yieldSlot,
} from './signals';
import {
  pickYields,
  projectKey,
  runPass,
  seedReplaces,
  signalReplaces,
  sumVectors,
  type GateSnapshot,
  type Lease,
  type Waiter,
} from './resource-gate-algo';

export interface ResourceGateInput {
  /** The platform total; null or absent means unset (every run waits as `pool_unset`). */
  pool?: ResourceVector | null;
  orgLimits?: Record<string, AllocationLimits>;
  projectLimits?: Record<string, AllocationLimits>;
  leases?: Lease[];
  queue?: Waiter[];
  failed?: Record<string, 'run_exceeds_allocation'>;
  /** Why each queued run waits, so a reason that changes across continue-as-new is still seen as a change. */
  reasons?: Record<string, WaitReason>;
  /** Next queue sequence number; carried so queue order survives continue-as-new. */
  seq?: number;
  /** Version of the limits held per tenant (`org:{orgId}` or the project key), where one is known. */
  versions?: Record<string, number>;
  /** Over-run runs: run id to when it went over its time limit (epoch ms). */
  over?: Record<string, number>;
  /** Over-run runs: run id to the last time limit it passed (epoch ms), where it passed more than one. */
  latestHit?: Record<string, number>;
  /** Over-run runs asked to yield: run id to the waiter it yielded for. */
  yielded?: Record<string, string>;
  /** Run id to when it was asked to yield (epoch ms), kept until the run says the yield is over (`yieldSettled`). */
  askedAt?: Record<string, number>;
  /** Set on continue-as-new: this gate carries its state over, so it must not rebuild its leases again. */
  rebuilt?: boolean;
}

const act = proxyActivities<Pick<Activities, 'readPlatformPool'>>({
  startToCloseTimeout: '30 seconds',
  retry: ACTIVITY_RETRY,
});

// The rebuild has no catch: the gate admits nothing until it has succeeded, so it retries until it does.
const rebuildAct = proxyActivities<Pick<Activities, 'restoreGateState'>>({
  startToCloseTimeout: '30 seconds',
  retry: CLUSTER_RETRY,
});

/** Gates the platform-total poll: an execution recorded before it replays without one. */
const GATE_READS_POOL_PATCH = 'gate-reads-pool';
/** Gates telling a queued run its reason changed: an execution recorded before it replays without the signal. */
const GATE_SIGNALS_REASON_PATCH = 'gate-signals-reason';
/** Gates naming the largest full level first: an execution recorded before it keeps naming the smallest. */
const GATE_REASON_ORDER_PATCH = 'gate-reason-order';
/** Gates the lease rebuild of a fresh gate: an execution recorded before it replays without the activity. */
const GATE_REBUILDS_LEASES_PATCH = 'gate-rebuilds-leases';
/** Gates stopping over-run runs for waiting ones: an execution recorded before it never yields. */
const GATE_YIELDS_PATCH = 'gate-yields-overrun';
const POOL_POLL_INTERVAL = '30 seconds';

/** Mirrors GATE_CONTINUE_AS_NEW_AFTER in @agentdesk/core (workflow code cannot import core). */
export const CONTINUE_AS_NEW_AFTER = 1000;

/**
 * The one platform-wide resource gate (id `resource-gate`): admits runs against the project, org and platform
 * allocations, so a run reserves its runner size at every level or waits. Handlers are synchronous and only mutate
 * state; the main loop admits, so ordering is deterministic. Only a run over its time limit is ever asked to give up
 * its capacity (`yieldSlot`): lowering a limit changes only future admissions. Grants signal `granted` to `run-{id}`; state carries through `continueAsNew`.
 */
export async function ResourceGateWorkflow(input: ResourceGateInput = {}): Promise<void> {
  let pool: ResourceVector | null = input.pool ?? null;
  const orgLimits: Record<string, AllocationLimits> = { ...(input.orgLimits ?? {}) };
  const projectLimits: Record<string, AllocationLimits> = { ...(input.projectLimits ?? {}) };
  const leases: Lease[] = [...(input.leases ?? [])];
  let queue: Waiter[] = [...(input.queue ?? [])];
  const failed: Record<string, 'run_exceeds_allocation'> = { ...(input.failed ?? {}) };
  const reasons: Record<string, WaitReason> = { ...(input.reasons ?? {}) };
  let seq = input.seq ?? 0;
  const over: Record<string, number> = { ...(input.over ?? {}) };
  const latestHit: Record<string, number> = { ...(input.latestHit ?? {}) };
  const yielded: Record<string, string> = { ...(input.yielded ?? {}) };
  const askedAt: Record<string, number> = { ...(input.askedAt ?? {}) };
  // Over-run runs picked to yield and not told yet.
  const toYield: string[] = [];
  // Version (newest `updated_at`, epoch ms) of the limits held per tenant key, where one is known.
  const versions: Record<string, number> = { ...(input.versions ?? {}) };
  const setVersion = (key: string, version: number | undefined): void => {
    if (version === undefined) delete versions[key];
    else versions[key] = version;
  };
  // Runs that need a (re)sent `granted`: newly granted, or a holder that asked again.
  const toGrant: string[] = [];
  // Queued runs whose reason changed and who have not been told yet.
  const toTell: { runId: string; reason: WaitReason }[] = [];
  let handled = 0;
  // Grants issued but not yet delivered; `settled` must not report true before they land.
  let granting = 0;
  let dirty = queue.length > 0 || leases.length > 0;
  // Roll over on the signal budget, or when Temporal says the history is long (activities and external signals grow it
  // too, and the budget counts only handled signals).
  const rolloverDue = (): boolean => handled >= CONTINUE_AS_NEW_AFTER || workflowInfo().continueAsNewSuggested;

  // Runs released while the lease rebuild is pending (null when none is): the rebuild read the database before they
  // ended, so its restore must not bring them back.
  let releasedDuringRebuild: Set<string> | null = null;

  // The workflow a holder or waiter is signalled at: a run's, or the setup test's own.
  const targetOf = (runId: string): string =>
    leases.find((l) => l.runId === runId)?.workflowId ??
    queue.find((w) => w.runId === runId)?.workflowId ??
    `run-${runId}`;

  const forget = (runId: string): void => {
    const l = leases.findIndex((x) => x.runId === runId);
    if (l >= 0) leases.splice(l, 1);
    queue = queue.filter((w) => w.runId !== runId);
    delete failed[runId];
    delete reasons[runId];
    const g = toGrant.indexOf(runId);
    if (g >= 0) toGrant.splice(g, 1);
    const t = toTell.findIndex((x) => x.runId === runId);
    if (t >= 0) toTell.splice(t, 1);
  };

  setHandler(resourceGateState, () => ({
    queue: queue.map((w) => ({ runId: w.runId, reason: reasons[w.runId] ?? null })),
    leases: leases.map((l) => l.runId),
    failed: { ...failed },
    settled:
      !dirty && toGrant.length === 0 && toTell.length === 0 && toYield.length === 0 && granting === 0 && !rolloverDue(),
  }));
  setHandler(gateTotals, () => {
    const byOrg: Record<string, ResourceVector> = {};
    for (const orgId of new Set(leases.map((l) => l.orgId))) {
      byOrg[orgId] = sumVectors(leases.filter((l) => l.orgId === orgId).map((l) => l.vector));
    }
    return { poolReserved: sumVectors(leases.map((l) => l.vector)), byOrg };
  });

  setHandler(requestResourceSlot, (payload, seed) => {
    handled += 1;
    dirty = true;
    if (seed) {
      // The environment is the truth for the platform total. Limits fill a gap or replace older ones (by version), so a
      // stale seed never overwrites a newer `setAllocation`, and a `setAllocation` that was lost is healed here.
      pool = seed.pool;
      const orgKey = `org:${payload.orgId}`;
      if (seed.org && seedReplaces(orgLimits[payload.orgId], versions[orgKey], seed.orgVersion)) {
        orgLimits[payload.orgId] = seed.org;
        setVersion(orgKey, seed.orgVersion);
      }
      const key = projectKey(payload.orgId, payload.projectId);
      if (seed.project && seedReplaces(projectLimits[key], versions[key], seed.projectVersion)) {
        projectLimits[key] = seed.project;
        setVersion(key, seed.projectVersion);
      }
    }
    if (leases.some((l) => l.runId === payload.runId)) {
      if (!toGrant.includes(payload.runId)) toGrant.push(payload.runId);
      return;
    }
    // A fresh request re-opens a run that failed: limits may have changed since.
    delete failed[payload.runId];
    if (queue.some((w) => w.runId === payload.runId)) return;
    seq += 1;
    queue.push({
      runId: payload.runId,
      ...(payload.workflowId === undefined ? {} : { workflowId: payload.workflowId }),
      orgId: payload.orgId,
      projectId: payload.projectId,
      vector: payload.vector,
      kind: payload.kind,
      seq,
    });
  });
  setHandler(releaseSlot, (runId) => {
    handled += 1;
    dirty = true;
    releasedDuringRebuild?.add(runId);
    delete over[runId];
    delete latestHit[runId];
    // A queued run that is released was cancelled. A holder that releases is on its way to its requeue, or its requeued
    // pod could not start and it will try again: the run says when the yield is over.
    if (queue.some((w) => w.runId === runId)) delete askedAt[runId];
    forget(runId);
  });
  setHandler(yieldSettled, (runId) => {
    handled += 1;
    dirty = true;
    delete askedAt[runId];
  });
  // A run re-sends this while it is over its limit, so a gate that was reset learns it again.
  setHandler(slotOvertime, (runId, overSinceMs, latestHitMs) => {
    handled += 1;
    dirty = true;
    over[runId] = overSinceMs;
    if (latestHitMs !== undefined) latestHit[runId] = latestHitMs;
  });
  setHandler(setAllocation, (p) => {
    handled += 1;
    dirty = true;
    const key = p.projectId === null ? `org:${p.orgId}` : projectKey(p.orgId, p.projectId);
    if (!signalReplaces(versions[key], p.version)) return;
    if (p.projectId === null) orgLimits[p.orgId] = p.limits;
    else projectLimits[key] = p.limits;
    setVersion(key, p.version);
  });
  // Rebuilds leases of runs that still hold capacity. A restored holder was granted before the reset, so it is not told
  // again, unless it is queued here (it asked after the reset). A lease already held is left alone (no double count).
  setHandler(restoreLeases, (p) => {
    handled += 1;
    dirty = true;
    for (const lease of p.leases) {
      // Released after the database read: the holder is gone, a lease for it would never be freed.
      if (releasedDuringRebuild?.has(lease.runId)) continue;
      if (leases.some((l) => l.runId === lease.runId)) continue;
      const waiting = queue.some((w) => w.runId === lease.runId);
      forget(lease.runId);
      leases.push(lease);
      // A queued run asked after the reset (a reopened or resumed run) and waits for `granted`: it never asks again.
      // A repeated grant is harmless.
      if (waiting) toGrant.push(lease.runId);
    }
  });

  // A gate that starts fresh (not continued) has lost the leases of runs that still hold capacity, and the limits.
  // The activity reads them from the database and signals them in; nothing is admitted until it has succeeded (no
  // catch: the activity retries), or an empty lease list would be over-admitted against.
  if (input.rebuilt !== true && patched(GATE_REBUILDS_LEASES_PATCH)) {
    // Not settled until the rebuild is done, so a reader never takes the empty lease list for the truth.
    dirty = true;
    releasedDuringRebuild = new Set();
    await rebuildAct.restoreGateState();
    // The restore signal is in the history before the activity result, so it has been handled by now.
    releasedDuringRebuild = null;
  }

  for (;;) {
    const wake = () => dirty || rolloverDue();
    // A restart with the platform total set never signals this long-lived gate, so while runs wait on an unset total it
    // re-reads the total itself, on a timer, until it sees one. Each poll counts toward the continue-as-new budget.
    if (pool === null && queue.length > 0 && patched(GATE_READS_POOL_PATCH)) {
      if (!(await condition(wake, POOL_POLL_INTERVAL))) {
        handled += 1;
        try {
          pool = await act.readPlatformPool();
        } catch {
          // Unreadable now: the next poll tries again.
        }
      }
    } else {
      await condition(wake);
    }
    dirty = false;
    const snapshot: GateSnapshot = {
      yielded,
      pool,
      orgLimits,
      projectLimits,
      leases,
      queue,
      legacyReasonOrder: !patched(GATE_REASON_ORDER_PATCH),
    };
    const pass = runPass(snapshot);
    for (const runId of pass.granted) {
      const w = queue.find((x) => x.runId === runId);
      if (w === undefined) continue;
      leases.push({
        runId,
        ...(w.workflowId === undefined ? {} : { workflowId: w.workflowId }),
        orgId: w.orgId,
        projectId: w.projectId,
        vector: w.vector,
      });
      queue = queue.filter((x) => x.runId !== runId);
      delete reasons[runId];
      toGrant.push(runId);
    }
    for (const f of pass.failed) {
      queue = queue.filter((x) => x.runId !== f.runId);
      failed[f.runId] = f.code;
      delete reasons[f.runId];
      delete askedAt[f.runId];
    }
    for (const w of pass.waiting) {
      const before = reasons[w.runId];
      reasons[w.runId] = w.reason;
      // The first reason came back with the run's request; only a change is news to the run.
      if (before !== undefined && before !== w.reason && patched(GATE_SIGNALS_REASON_PATCH)) {
        toTell.push({ runId: w.runId, reason: w.reason });
      }
    }

    // A yield is remembered while its waiter is queued, and while the yielded run still holds what it was asked for.
    for (const [runId, forRunId] of Object.entries(yielded)) {
      if (!queue.some((w) => w.runId === forRunId) && !leases.some((l) => l.runId === runId)) delete yielded[runId];
    }
    if (Object.keys(over).length > 0 && patched(GATE_YIELDS_PATCH)) {
      for (const y of pickYields({ ...snapshot, leases, queue }, over, yielded, askedAt, latestHit)) {
        yielded[y.runId] = y.forRunId;
        askedAt[y.runId] = Date.now();
        toYield.push(y.runId);
      }
    }

    while (toGrant.length > 0) {
      const runId = toGrant.shift();
      if (runId === undefined) break;
      granting += 1;
      try {
        await getExternalWorkflowHandle(targetOf(runId)).signal(granted);
      } catch {
        // The run workflow is gone (finished or never started): its reservation is of no use to anyone.
        const l = leases.findIndex((x) => x.runId === runId);
        if (l >= 0) {
          leases.splice(l, 1);
          dirty = true;
        }
      } finally {
        granting -= 1;
      }
    }
    while (toTell.length > 0) {
      const next = toTell.shift();
      if (next === undefined) break;
      granting += 1;
      try {
        await getExternalWorkflowHandle(targetOf(next.runId)).signal(waitReasonChanged, next.reason);
      } catch {
        // The run workflow is gone: nothing to tell.
      } finally {
        granting -= 1;
      }
    }
    while (toYield.length > 0) {
      const runId = toYield.shift();
      if (runId === undefined) break;
      granting += 1;
      try {
        await getExternalWorkflowHandle(targetOf(runId)).signal(yieldSlot);
      } catch {
        // The run workflow is gone: its reservation is of no use to anyone.
        delete over[runId];
        delete latestHit[runId];
        delete yielded[runId];
        delete askedAt[runId];
        const l = leases.findIndex((x) => x.runId === runId);
        if (l >= 0) {
          leases.splice(l, 1);
          dirty = true;
        }
      } finally {
        granting -= 1;
      }
    }
    if (rolloverDue() && !dirty) {
      await continueAsNew<typeof ResourceGateWorkflow>({
        pool,
        orgLimits,
        projectLimits,
        leases: [...leases],
        queue: [...queue],
        failed: { ...failed },
        reasons: { ...reasons },
        seq,
        over: { ...over },
        latestHit: { ...latestHit },
        yielded: { ...yielded },
        askedAt: { ...askedAt },
        versions: { ...versions },
        rebuilt: true,
      });
    }
  }
}
