import { describe, expect, it } from 'vitest';
import { GrantWriter, type GrantBackend, type KubeGateway } from '@agentdesk/core';
import { createDb } from '@agentdesk/db';
import { reconcile, startLostWebhookChecks, type ReconcileTemporal } from '../src/activities/reconcile.activity';

// Objects whose labels are not UUIDs belong to no run or setup test, so reconcile never reads the database for them.
// The pool is lazy: a query would fail to connect, so a passing test proves none was made.
const db = createDb('postgres://nobody@127.0.0.1:1/none');

const BAD = { orgId: 'not-a-uuid', projectId: 'p1' };

const unused = async (): Promise<never> => {
  throw new Error('unused');
};

function kubeWith(over: Partial<KubeGateway>): KubeGateway {
  return {
    ensureSecret: unused,
    replaceSecretData: unused,
    readSecret: async () => null,
    deleteSecret: async () => undefined,
    ensureJob: unused,
    getRunPod: async () => null,
    setJobDeadline: unused,
    streamLogs: () => ({ [Symbol.asyncIterator]: () => ({ next: unused }) }),
    exec: unused,
    deleteJob: async () => undefined,
    listRunJobs: async () => [],
    listSetupTestJobs: async () => [],
    listRunSecrets: async () => [],
    listSetupTestSecrets: async () => [],
    ensureVolumeClaim: unused,
    deleteVolumeClaim: unused,
    keepsPodResources: unused,
    listRunVolumeClaims: async () => [],
    ...over,
  };
}

const temporal = (over: Partial<ReconcileTemporal> = {}): ReconcileTemporal => ({
  isWorkflowOpen: async () => true,
  listOpenGateProjectIds: async () => [],
  gateRuns: async () => [],
  releaseSlot: async () => undefined,
  resourceGateRuns: async () => [],
  releaseResourceSlot: async () => undefined,
  ...over,
});

const setupTest = { setupTimeoutSeconds: 60 };

describe('reconcile with malformed labels', () => {
  it('deletes objects whose labels are not ids, without a database read', async () => {
    const deleted: string[] = [];
    const out = await reconcile({
      db,
      setupTest,
      temporal: temporal(),
      kube: kubeWith({
        listRunJobs: async () => [{ jobName: 'run-job', runId: 'bad', ...BAD }],
        listRunSecrets: async () => [{ secretName: 'run-orphan', runId: 'bad', ...BAD }],
        listRunVolumeClaims: async () => [{ name: 'run-vol', runId: 'bad', ...BAD }],
        deleteVolumeClaim: async (name) => void deleted.push(`volume:${name}`),
        listSetupTestJobs: async () => [{ jobName: 'st-job', setupTestId: 'bad', ...BAD }],
        listSetupTestSecrets: async () => [{ secretName: 'st-orphan', setupTestId: 'bad', ...BAD }],
        deleteJob: async (name) => void deleted.push(`job:${name}`),
        deleteSecret: async (name) => void deleted.push(`secret:${name}`),
      }),
    });
    expect(out).toEqual({
      deletedJobs: 1,
      deletedSecrets: 1,
      releasedSlots: 0,
      deletedSetupTestJobs: 1,
      deletedSetupTestSecrets: 1,
      deletedGrants: 0,
      deletedVolumes: 1,
      expiredRuns: 0,
    });
    expect(deleted).toEqual([
      'job:run-job',
      'secret:run-job',
      'secret:run-orphan',
      'volume:run-vol',
      'job:st-job',
      'secret:st-job',
      'secret:st-orphan',
    ]);
  });
});

describe('reconcile of the resource gate', () => {
  it('releases leases and queued entries whose run workflow is closed, and keeps open ones', async () => {
    const released: string[] = [];
    const out = await reconcile({
      db,
      setupTest,
      temporal: temporal({
        isWorkflowOpen: async (id) => id === 'run-live',
        resourceGateRuns: async () => ['live', 'dead-lease', 'dead-queued'],
        releaseResourceSlot: async (runId) => void released.push(runId),
      }),
      kube: kubeWith({}),
    });
    expect(released).toEqual(['dead-lease', 'dead-queued']);
    expect(out.releasedSlots).toBe(2);
  });

  it('keeps the lease of a setup test whose workflow is open and releases one whose workflow is closed', async () => {
    const released: string[] = [];
    await reconcile({
      db,
      setupTest,
      temporal: temporal({
        isWorkflowOpen: async (id) => id === 'setup-test-live',
        resourceGateRuns: async () => ['live', 'gone'],
        releaseResourceSlot: async (runId) => void released.push(runId),
      }),
      kube: kubeWith({}),
    });
    expect(released).toEqual(['gone']);
  });

  it('warns and keeps going when the resource gate cannot be read', async () => {
    const warnings: string[] = [];
    const out = await reconcile({
      db,
      setupTest,
      log: { warn: (msg) => void warnings.push(msg) },
      temporal: temporal({
        resourceGateRuns: async () => {
          throw new Error('down');
        },
      }),
      kube: kubeWith({}),
    });
    expect(out.releasedSlots).toBe(0);
    expect(warnings).toEqual(['reconcile: resource gate cleanup failed']);
  });
});

describe('reconcile failure handling', () => {
  it('logs only the error name for each failed cleanup and keeps going', async () => {
    const warnings: { msg: string; meta: Record<string, unknown> | undefined }[] = [];
    class KubeDown extends Error {
      override name = 'KubeDown';
    }
    const fail = async (): Promise<never> => {
      throw new KubeDown('token ghs_secretvalue leaked in the message');
    };
    const out = await reconcile({
      db,
      setupTest,
      log: { warn: (msg, meta) => void warnings.push({ msg, meta }) },
      temporal: temporal({
        listOpenGateProjectIds: async () => ['proj-1'],
        gateRuns: fail,
      }),
      kube: kubeWith({
        listRunJobs: async () => [{ jobName: 'run-job', runId: 'bad', ...BAD }],
        listRunSecrets: async () => [{ secretName: 'run-orphan', runId: 'bad', ...BAD }],
        listRunVolumeClaims: async () => [{ name: 'run-vol', runId: 'bad', ...BAD }],
        deleteVolumeClaim: fail,
        listSetupTestJobs: async () => [{ jobName: 'st-job', setupTestId: 'bad', ...BAD }],
        listSetupTestSecrets: async () => [{ secretName: 'st-orphan', setupTestId: 'bad', ...BAD }],
        deleteJob: fail,
        deleteSecret: fail,
      }),
    });
    expect(out).toEqual({
      deletedJobs: 0,
      deletedSecrets: 0,
      releasedSlots: 0,
      deletedSetupTestJobs: 0,
      deletedSetupTestSecrets: 0,
      deletedGrants: 0,
      deletedVolumes: 0,
      expiredRuns: 0,
    });
    expect(warnings.map((w) => w.msg)).toEqual([
      'reconcile: job cleanup failed',
      'reconcile: secret cleanup failed',
      'reconcile: volume cleanup failed',
      'reconcile: setup test job cleanup failed',
      'reconcile: setup test secret cleanup failed',
      'reconcile: gate cleanup failed',
    ]);
    for (const w of warnings) expect(w.meta).toMatchObject({ error: 'KubeDown' });
    expect(JSON.stringify(warnings)).not.toContain('ghs_secretvalue');
  });

  it('reports an unnamed thrown value as unknown', async () => {
    const warnings: Record<string, unknown>[] = [];
    await reconcile({
      db,
      setupTest,
      log: { warn: (_msg, meta) => void warnings.push(meta ?? {}) },
      temporal: temporal(),
      kube: kubeWith({
        listRunJobs: async () => [{ jobName: 'run-job', runId: 'bad', ...BAD }],
        deleteJob: () => Promise.reject('plain string'),
      }),
    });
    expect(warnings).toEqual([{ job: 'run-job', error: 'unknown' }]);
  });
});

describe('reconcile of lost webhook checks', () => {
  it('reconcile starts lost checks and counts the ones it started', async () => {
    const starts: string[] = [];
    const count = await startLostWebhookChecks({
      db,
      starter: {
        start: async (_type, o) => {
          starts.push(o.workflowId);
          return {};
        },
      },
      sources: {
        orgIds: async () => ['o1', 'o2'],
        connectionsNeedingCheck: async (_db, orgId) => (orgId === 'o1' ? ['c1', 'c2'] : []),
      },
    });
    expect(count).toBe(2);
    expect(starts).toEqual(['webhook-check-c1', 'webhook-check-c2']);
  });
});

describe('reconcile of broker grants without a database read', () => {
  const grantBackend = (over: Partial<GrantBackend>): GrantBackend => ({
    namespace: 'test',
    put: async () => undefined,
    get: async () => null,
    delete: async () => undefined,
    list: async () => [],
    ...over,
  });
  const labelled = (name: string, runId: string) => ({
    name,
    labels: { 'agentdesk/org-id': 'not-a-uuid', 'agentdesk/run-id': runId },
  });

  it('logs only the error name and keeps going when the grant list fails', async () => {
    const warnings: { msg: string; meta: Record<string, unknown> | undefined }[] = [];
    const out = await reconcile({
      db,
      setupTest,
      log: { warn: (msg, meta) => void warnings.push({ msg, meta }) },
      temporal: temporal(),
      kube: kubeWith({}),
      grants: new GrantWriter(
        grantBackend({
          list: async () => {
            throw new Error('token ghs_secretvalue leaked');
          },
        }),
      ),
    });
    expect(out.deletedGrants).toBe(0);
    expect(warnings.map((w) => w.msg)).toEqual(['reconcile: grant list failed']);
    expect(JSON.stringify(warnings)).not.toContain('ghs_secretvalue');
  });

  it('a grant whose labels cannot name a secret is a warning per grant, never a thrown error', async () => {
    const warnings: Record<string, unknown>[] = [];
    const out = await reconcile({
      db,
      setupTest,
      log: { warn: (_msg, meta) => void warnings.push(meta ?? {}) },
      temporal: temporal(),
      kube: kubeWith({}),
      grants: new GrantWriter(grantBackend({ list: async () => [labelled('g-1', 'bad'), labelled('g-2', 'bad2')] })),
    });
    expect(out.deletedGrants).toBe(0);
    expect(warnings).toEqual([
      { grant: 'g-1', error: 'Error' },
      { grant: 'g-2', error: 'Error' },
    ]);
  });
});
