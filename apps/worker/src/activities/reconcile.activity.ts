import { inArray } from 'drizzle-orm';
import { FINAL_RUN_STATUSES, isSettled, RunStatus } from '@agentdesk/contracts';
import { runWorkflowId, setupTestWorkflowId, type Clock, type GrantWriter, type KubeGateway } from '@agentdesk/core';
import { runs, setupTests, withOrg, type Db } from '@agentdesk/db';
import { and, eq } from 'drizzle-orm';
import { setRunStatusTx } from './run-status.activity';
import { startWebhookChecks, type WebhookCheckSources, type WebhookCheckStarter } from './webhook-check.activity';

/** The Temporal operations reconcile needs (implemented over the client in temporal-ops.ts). */
export interface ReconcileTemporal {
  /** True while the workflow execution is running; false when closed or unknown. */
  isWorkflowOpen(workflowId: string): Promise<boolean>;
  /** Project ids of running `gate-{projectId}` workflows. */
  listOpenGateProjectIds(): Promise<string[]>;
  /** Run ids the gate holds (active and queued). */
  gateRuns(projectId: string): Promise<string[]>;
  releaseSlot(projectId: string, runId: string): Promise<void>;
  /** Run ids the shared `resource-gate` holds (leases and queued); empty when that workflow is not running. */
  resourceGateRuns(): Promise<string[]>;
  releaseResourceSlot(runId: string): Promise<void>;
}

export interface ReconcileLogger {
  info?(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error?(msg: string, meta?: Record<string, unknown>): void;
}

export interface ReconcileDeps {
  db: Db;
  kube: KubeGateway;
  temporal: ReconcileTemporal;
  log?: ReconcileLogger;
  /** Platform limits that bound a setup test's lifetime (config `RUN_SETUP_TIMEOUT_SECONDS`). */
  setupTest: { setupTimeoutSeconds: number };
  /** Credential broker grants; when set, a grant with no live run or setup test is removed. */
  grants?: GrantWriter;
  /** Defaults to the system clock. */
  clock?: Clock;
}

/** Slack on top of the setup timeout before a setup test's Job or Secret counts as leaked. */
const SETUP_TEST_GRACE_SECONDS = 600;

/** A kept session's volume is deleted this long after `sessionExpiresAt` if its workflow has not already done so. */
export const SESSION_EXPIRY_GRACE_SECONDS = 3600;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isFinal = (s: string): boolean => (FINAL_RUN_STATUSES as readonly string[]).includes(s);

export interface ReconcileResult {
  deletedJobs: number;
  /** Run Secrets deleted on their own (their Job was already gone or never created). */
  deletedSecrets: number;
  releasedSlots: number;
  /** Setup-test Jobs and Secrets deleted (their test is missing, ended or overdue); never run objects. */
  deletedSetupTestJobs: number;
  deletedSetupTestSecrets: number;
  /** Broker grants removed (their run or setup test is missing, ended or its workflow is closed). */
  deletedGrants: number;
  /** Run volume claims deleted (run missing, settled, session long expired, or workflow closed). */
  deletedVolumes: number;
  /** Paused runs whose workflow was closed, written as `expired`. */
  expiredRuns: number;
}

/** Statuses during which a Secret may legitimately exist without its Job (createRunSecretAndJob in flight). */
const CREATING = new Set(['queued', 'starting']);

/**
 * Runs daily.
 * (1) Deletes run Jobs (and their Secrets) whose run is final or missing, or whose workflow is closed.
 * (2) Deletes run Secrets whose run is final or missing or whose workflow is closed, and Secrets whose Job is gone
 *     while the run is past `starting` (a leaked token), even when no Job exists.
 * (3) Releases gate slots held by runs whose workflow is closed (a terminated RunWorkflow never reached its
 *     `releaseSlot`).
 * (4) Deletes setup-test Jobs and Secrets whose test row is missing, has `ended_at`, or is older than
 *     `created_at + setup timeout + 600 s` (a Secret is also deleted when its Job never existed).
 * (5) Deletes run volume claims whose run is missing or settled, whose kept session expired over
 *     SESSION_EXPIRY_GRACE_SECONDS ago, or whose workflow is closed. A `paused` run with a closed workflow is first
 *     written as `expired`; a `succeeded` run with a kept session and a closed workflow loses its session expiry.
 *     A run with a kept session has a volume and no Job or Secret; that is not a leak.
 * (6) Removes broker grants whose run or setup test is missing or ended, or whose workflow is closed (a run grant
 *     also when the run is final); a setup-test grant uses the setup-test age rule.
 * Runs are looked up per org from the objects' labels, each under `withOrg`. Every step is idempotent; a failure on
 * one object is logged (error name only) and skipped.
 */
export async function reconcile(deps: ReconcileDeps): Promise<ReconcileResult> {
  const { db, kube, temporal } = deps;
  const out: ReconcileResult = {
    deletedJobs: 0,
    deletedSecrets: 0,
    releasedSlots: 0,
    deletedSetupTestJobs: 0,
    deletedSetupTestSecrets: 0,
    deletedGrants: 0,
    deletedVolumes: 0,
    expiredRuns: 0,
  };
  const warn = (msg: string, meta: Record<string, unknown>, err: unknown): void =>
    deps.log?.warn(msg, { ...meta, error: err instanceof Error ? err.name : 'unknown' });

  const jobs = await kube.listRunJobs();
  const secrets = await kube.listRunSecrets();
  const jobNames = new Set(jobs.map((j) => j.jobName));

  // Run status per run id, read per org. Labels are ours, but a malformed one must not reach withOrg or a query:
  // such an object belongs to no run (status undefined → deleted).
  const runIdsByOrg = new Map<string, Set<string>>();
  for (const ref of [...jobs, ...secrets]) {
    if (!UUID.test(ref.orgId) || !UUID.test(ref.runId)) continue;
    runIdsByOrg.set(ref.orgId, (runIdsByOrg.get(ref.orgId) ?? new Set()).add(ref.runId));
  }
  const status = new Map<string, string>();
  for (const [orgId, ids] of runIdsByOrg) {
    const rows = await withOrg(db, orgId, (tx) =>
      tx
        .select({ id: runs.id, orgId: runs.orgId, status: runs.status })
        .from(runs)
        .where(inArray(runs.id, [...ids])),
    );
    for (const r of rows) status.set(`${r.orgId}/${r.id}`, r.status);
  }
  const statusOf = (ref: { orgId: string; runId: string }): string | undefined =>
    status.get(`${ref.orgId}/${ref.runId}`);

  const open = new Map<string, Promise<boolean>>();
  const isOpen = (runId: string): Promise<boolean> => {
    let p = open.get(runId);
    if (!p) {
      p = temporal.isWorkflowOpen(runWorkflowId(runId));
      open.set(runId, p);
    }
    return p;
  };
  const stale = async (ref: { orgId: string; runId: string }): Promise<boolean> => {
    const s = statusOf(ref);
    return s === undefined || isFinal(s) || !(await isOpen(ref.runId));
  };

  const deletedWithJob = new Set<string>();
  for (const job of jobs) {
    try {
      if (!(await stale(job))) continue;
      await kube.deleteJob(job.jobName);
      await kube.deleteSecret(job.jobName);
      deletedWithJob.add(job.jobName);
      out.deletedJobs += 1;
    } catch (err) {
      warn('reconcile: job cleanup failed', { job: job.jobName }, err);
    }
  }

  for (const secret of secrets) {
    if (deletedWithJob.has(secret.secretName)) continue;
    try {
      const s = statusOf(secret);
      const orphan = !jobNames.has(secret.secretName) && !(s !== undefined && CREATING.has(s));
      if (!orphan && !(await stale(secret))) continue;
      await kube.deleteSecret(secret.secretName);
      out.deletedSecrets += 1;
    } catch (err) {
      warn('reconcile: secret cleanup failed', { secret: secret.secretName }, err);
    }
  }

  await reconcileVolumes(deps, out, warn, isOpen);

  await reconcileSetupTests(deps, out, warn);

  await reconcileGrants(deps, out, warn, isOpen);

  for (const projectId of await temporal.listOpenGateProjectIds()) {
    try {
      for (const runId of await temporal.gateRuns(projectId)) {
        if (await isOpen(runId)) continue;
        await temporal.releaseSlot(projectId, runId);
        out.releasedSlots += 1;
      }
    } catch (err) {
      warn('reconcile: gate cleanup failed', { projectId }, err);
    }
  }

  // The shared resource gate keeps a lease per admitted run: one whose run workflow ended without releasing (terminated,
  // timed out) would hold its capacity for good.
  try {
    for (const runId of await temporal.resourceGateRuns()) {
      // The gate id is a run id, or a setup test id (a test holds a slot while its pod lives).
      if ((await isOpen(runId)) || (await temporal.isWorkflowOpen(setupTestWorkflowId(runId)))) continue;
      await temporal.releaseResourceSlot(runId);
      out.releasedSlots += 1;
    }
  } catch (err) {
    warn('reconcile: resource gate cleanup failed', {}, err);
  }
  return out;
}

/** Run volume claims, judged per run under `withOrg`. A malformed label belongs to no run (run missing → deleted). */
async function reconcileVolumes(
  deps: ReconcileDeps,
  out: ReconcileResult,
  warn: (msg: string, meta: Record<string, unknown>, err: unknown) => void,
  isOpen: (runId: string) => Promise<boolean>,
): Promise<void> {
  const { db, kube } = deps;
  const now = (deps.clock ?? { now: () => new Date() }).now();
  const volumes = await kube.listRunVolumeClaims();
  const idsByOrg = new Map<string, Set<string>>();
  for (const v of volumes) {
    if (!UUID.test(v.orgId) || !UUID.test(v.runId)) continue;
    idsByOrg.set(v.orgId, (idsByOrg.get(v.orgId) ?? new Set()).add(v.runId));
  }
  const rows = new Map<string, { status: string; sessionExpiresAt: Date | null }>();
  for (const [orgId, ids] of idsByOrg) {
    const found = await withOrg(db, orgId, (tx) =>
      tx
        .select({ id: runs.id, orgId: runs.orgId, status: runs.status, sessionExpiresAt: runs.sessionExpiresAt })
        .from(runs)
        .where(inArray(runs.id, [...ids])),
    );
    for (const r of found) rows.set(`${r.orgId}/${r.id}`, r);
  }

  for (const v of volumes) {
    try {
      const row = rows.get(`${v.orgId}/${v.runId}`);
      const parsed = row ? RunStatus.safeParse(row.status) : null;
      let doDelete = row === undefined || parsed === null || !parsed.success;
      if (row && parsed?.success) {
        const status = parsed.data;
        const closed = !(await isOpen(v.runId));
        const expiresAt = row.sessionExpiresAt;
        const longExpired =
          expiresAt !== null && expiresAt.getTime() < now.getTime() - SESSION_EXPIRY_GRACE_SECONDS * 1000;
        doDelete =
          closed || longExpired || isSettled({ status, sessionExpiresAt: expiresAt?.toISOString() ?? null }, now);
        if (closed && status === 'paused') {
          const changed = await withOrg(db, v.orgId, async (tx) => {
            const res = await setRunStatusTx(
              tx,
              { orgId: v.orgId, runId: v.runId, status: 'expired', session: null, at: now.toISOString() },
              { onlyFrom: ['paused'] },
            );
            return res.changed;
          });
          if (changed) out.expiredRuns += 1;
        } else if (closed && status === 'succeeded' && expiresAt !== null) {
          await withOrg(db, v.orgId, (tx) =>
            tx
              .update(runs)
              .set({ sessionExpiresAt: null })
              .where(and(eq(runs.id, v.runId), eq(runs.status, 'succeeded'))),
          );
        }
      }
      if (!doDelete) continue;
      await kube.deleteVolumeClaim(v.name);
      out.deletedVolumes += 1;
    } catch (err) {
      warn('reconcile: volume cleanup failed', { volume: v.name }, err);
    }
  }
}

/**
 * Setup-test objects (label `agentdesk/kind=setup-test`) are separate from run objects: nothing here reads or deletes a
 * run Job or Secret. A test row is looked up per org under `withOrg`, from the object's labels; a malformed label
 * belongs to no test (row missing → deleted). A Secret with no Job is judged by the same rule, so one whose Job is
 * still being created (row live, young) is kept.
 */
async function reconcileSetupTests(
  deps: ReconcileDeps,
  out: ReconcileResult,
  warn: (msg: string, meta: Record<string, unknown>, err: unknown) => void,
): Promise<void> {
  const { db, kube } = deps;
  const jobs = await kube.listSetupTestJobs();
  const secrets = await kube.listSetupTestSecrets();
  const idsByOrg = new Map<string, Set<string>>();
  for (const ref of [...jobs, ...secrets]) {
    if (!UUID.test(ref.orgId) || !UUID.test(ref.setupTestId)) continue;
    idsByOrg.set(ref.orgId, (idsByOrg.get(ref.orgId) ?? new Set()).add(ref.setupTestId));
  }
  const rows = new Map<string, { createdAt: Date; endedAt: Date | null }>();
  for (const [orgId, ids] of idsByOrg) {
    const found = await withOrg(db, orgId, (tx) =>
      tx
        .select({
          id: setupTests.id,
          orgId: setupTests.orgId,
          createdAt: setupTests.createdAt,
          endedAt: setupTests.endedAt,
        })
        .from(setupTests)
        .where(inArray(setupTests.id, [...ids])),
    );
    for (const r of found) rows.set(`${r.orgId}/${r.id}`, r);
  }
  const maxAgeMs = (deps.setupTest.setupTimeoutSeconds + SETUP_TEST_GRACE_SECONDS) * 1000;
  const nowMs = (deps.clock ?? { now: () => new Date() }).now().getTime();
  // A test can wait for a capacity slot with no time limit, so its row's age says nothing about its pod: an old row
  // whose workflow is still open is kept.
  const stale = async (ref: { orgId: string; setupTestId: string }): Promise<boolean> => {
    const row = rows.get(`${ref.orgId}/${ref.setupTestId}`);
    if (row === undefined || row.endedAt !== null) return true;
    if (nowMs <= row.createdAt.getTime() + maxAgeMs) return false;
    return !(await deps.temporal.isWorkflowOpen(setupTestWorkflowId(ref.setupTestId)));
  };

  const deletedWithJob = new Set<string>();
  for (const job of jobs) {
    try {
      if (!(await stale(job))) continue;
      await kube.deleteJob(job.jobName);
      await kube.deleteSecret(job.jobName);
      deletedWithJob.add(job.jobName);
      out.deletedSetupTestJobs += 1;
    } catch (err) {
      warn('reconcile: setup test job cleanup failed', { job: job.jobName }, err);
    }
  }
  for (const secret of secrets) {
    if (deletedWithJob.has(secret.secretName)) continue;
    try {
      if (!(await stale(secret))) continue;
      await kube.deleteSecret(secret.secretName);
      out.deletedSetupTestSecrets += 1;
    } catch (err) {
      warn('reconcile: setup test secret cleanup failed', { secret: secret.secretName }, err);
    }
  }
}

/**
 * Broker grants, judged per org under `withOrg` from the grant's own org and subject labels, so an id that belongs to
 * another org never keeps a grant alive. A grant with a malformed label belongs to no subject (deleted).
 */
async function reconcileGrants(
  deps: ReconcileDeps,
  out: ReconcileResult,
  warn: (msg: string, meta: Record<string, unknown>, err: unknown) => void,
  isOpen: (runId: string) => Promise<boolean>,
): Promise<void> {
  const { db, grants } = deps;
  if (!grants) return;
  let listed: Awaited<ReturnType<GrantWriter['list']>>;
  try {
    listed = await grants.list();
  } catch (err) {
    warn('reconcile: grant list failed', {}, err);
    return;
  }
  const runIds = new Map<string, Set<string>>();
  const testIds = new Map<string, Set<string>>();
  for (const g of listed) {
    if (!UUID.test(g.orgId) || !UUID.test(g.subjectId)) continue;
    const by = g.subject === 'run' ? runIds : testIds;
    by.set(g.orgId, (by.get(g.orgId) ?? new Set()).add(g.subjectId));
  }
  const runStatus = new Map<string, string>();
  for (const [orgId, ids] of runIds) {
    const rows = await withOrg(db, orgId, (tx) =>
      tx
        .select({ id: runs.id, orgId: runs.orgId, status: runs.status })
        .from(runs)
        .where(inArray(runs.id, [...ids])),
    );
    for (const r of rows) runStatus.set(`${r.orgId}/${r.id}`, r.status);
  }
  const tests = new Map<string, { createdAt: Date; endedAt: Date | null }>();
  for (const [orgId, ids] of testIds) {
    const rows = await withOrg(db, orgId, (tx) =>
      tx
        .select({
          id: setupTests.id,
          orgId: setupTests.orgId,
          createdAt: setupTests.createdAt,
          endedAt: setupTests.endedAt,
        })
        .from(setupTests)
        .where(inArray(setupTests.id, [...ids])),
    );
    for (const r of rows) tests.set(`${r.orgId}/${r.id}`, r);
  }
  const maxAgeMs = (deps.setupTest.setupTimeoutSeconds + SETUP_TEST_GRACE_SECONDS) * 1000;
  const nowMs = (deps.clock ?? { now: () => new Date() }).now().getTime();
  const orphan = async (g: (typeof listed)[number]): Promise<boolean> => {
    const key = `${g.orgId}/${g.subjectId}`;
    if (!UUID.test(g.orgId) || !UUID.test(g.subjectId)) return true;
    if (g.subject === 'run') {
      const s = runStatus.get(key);
      return s === undefined || isFinal(s) || !(await isOpen(g.subjectId));
    }
    const row = tests.get(key);
    if (row === undefined || row.endedAt !== null) return true;
    if (nowMs <= row.createdAt.getTime() + maxAgeMs) return false;
    return !(await deps.temporal.isWorkflowOpen(setupTestWorkflowId(g.subjectId)));
  };
  for (const g of listed) {
    try {
      if (!(await orphan(g))) continue;
      await grants.remove(g.orgId, g.subject, g.subjectId);
      out.deletedGrants += 1;
    } catch (err) {
      warn('reconcile: grant cleanup failed', { grant: g.name }, err);
    }
  }
}

/**
 * Starts a webhook check for every connection that has a Webhook path without a recorded target, for checks lost to a
 * reset or a deploy that missed them. Returns how many were started.
 */
export async function startLostWebhookChecks(deps: {
  db: Db;
  starter: WebhookCheckStarter;
  sources: WebhookCheckSources;
}): Promise<number> {
  return startWebhookChecks(deps.starter, deps.db, deps.sources);
}
