import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { V1Container, V1Job } from '@kubernetes/client-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeKubeGateway } from '../../src/kube/fake-gateway';
import { buildRunJob } from '../../src/kube/job-spec';

const ORG = '22222222-2222-4222-8222-222222222222';
const PROJECT = '33333333-3333-4333-8333-333333333333';
const idOf = (n: number) => `1111111${n}-1111-4111-8111-111111111111`;

const jobFor = (n: number, size: { cpuMillicores: number; memoryMiB: number }, setupScript: string | null = null) =>
  buildRunJob({
    runId: idOf(n),
    orgId: ORG,
    projectId: PROJECT,
    image: 'fake',
    prompt: 'p',
    checkoutRef: 'main',
    credentialEnvKeys: [],
    gitUsername: 'x-access-token',
    gitHost: 'fake.invalid',
    cliTokenEnvName: 'GH_TOKEN',
    maxTurns: null,
    agentEnv: [],
    deadlineSeconds: 60,
    resume: false,
    botName: 'bot',
    botEmail: 'bot@x.invalid',
    author: { name: 'bot', email: 'bot@x.invalid', authorizedBy: 'bot' },
    pluginMarketplaces: {},
    setupTimeoutSeconds: 600,
    setupScript,
    runnerSize: size,
    pod: {
      cpuRequest: '100m',
      cpuLimit: '1',
      memoryRequest: '128Mi',
      memoryLimit: '1Gi',
      ephemeralStorageLimit: '1Gi',
      workspaceSizeLimit: '1Gi',
    },
  });

describe('FakeKubeGateway capacity', () => {
  let dir: string;
  let gw: FakeKubeGateway;
  const SIZE = { cpuMillicores: 1000, memoryMiB: 1024 };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fake-kube-cap-'));
    gw = new FakeKubeGateway(dir, { turnMs: 50, capacity: { cpuMillicores: 2000, memoryMiB: 2048 } });
  });

  afterEach(async () => {
    await gw.killAll();
    await rm(dir, { recursive: true, force: true });
  });

  it('rejects a job beyond its capacity with a clear error', async () => {
    await gw.ensureJob(jobFor(1, SIZE));
    await gw.ensureJob(jobFor(2, SIZE));
    await expect(gw.ensureJob(jobFor(3, SIZE))).rejects.toThrow(/exceeds the cluster capacity/);
    expect((await gw.listRunJobs()).map((j) => j.jobName).sort()).toEqual([`run-${idOf(1)}`, `run-${idOf(2)}`]);
  });

  it('frees capacity when a job is deleted', async () => {
    await gw.ensureJob(jobFor(1, SIZE));
    await gw.ensureJob(jobFor(2, SIZE));
    await gw.deleteJob(`run-${idOf(1)}`);
    await expect(gw.ensureJob(jobFor(3, SIZE))).resolves.toBeUndefined();
  });

  it('is unlimited without a capacity', async () => {
    const open = new FakeKubeGateway(join(dir, 'open'), { turnMs: 50 });
    for (const n of [1, 2, 3]) await open.ensureJob(jobFor(n, SIZE));
    await open.killAll();
  });
});

describe('FakeKubeGateway capacity counts every container', () => {
  let dir: string;
  let gw: FakeKubeGateway;
  const MAIN = { cpuMillicores: 1000, memoryMiB: 1024 };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fake-kube-cap-all-'));
    gw = new FakeKubeGateway(dir, { turnMs: 50, capacity: { cpuMillicores: 2000, memoryMiB: 2048 } });
  });

  afterEach(async () => {
    await gw.killAll();
    await rm(dir, { recursive: true, force: true });
  });

  const withInit = (n: number, init: V1Container[]): V1Job => {
    const job = jobFor(n, MAIN);
    const pod = job.spec?.template.spec;
    if (pod) pod.initContainers = init;
    return job;
  };
  const container = (name: string, cpu: string, memory: string, restartPolicy?: 'Always'): V1Container => ({
    name,
    image: 'fake',
    ...(restartPolicy ? { restartPolicy } : {}),
    resources: { limits: { cpu, memory } },
  });

  it("counts every container's limits, native sidecars included", async () => {
    // 1 cpu + 1Gi main plus a 500m + 512Mi sidecar: 1500m and 1536Mi each, so a second one does not fit in 2000m.
    await gw.ensureJob(withInit(1, [container('side', '500m', '512Mi', 'Always')]));
    await expect(gw.ensureJob(withInit(2, [container('side', '500m', '512Mi', 'Always')]))).rejects.toThrow(
      /exceeds the cluster capacity: needs 1500m cpu and 1536Mi memory/,
    );
  });

  it('counts init containers by the max rule', async () => {
    // A plain init container larger than the main container sets the pod's size: 1500m and 1536Mi.
    await expect(gw.ensureJob(withInit(1, [container('setup', '1500m', '1536Mi')]))).resolves.toBeUndefined();
    await expect(gw.ensureJob(withInit(2, [container('setup', '1500m', '1536Mi')]))).rejects.toThrow(
      /needs 1500m cpu and 1536Mi memory/,
    );
    // A small one does not add to the main container's limits.
    await gw.deleteJob(`run-${idOf(1)}`);
    await gw.ensureJob(withInit(3, [container('small', '250m', '256Mi')]));
    await expect(gw.ensureJob(withInit(4, [container('small', '250m', '256Mi')]))).resolves.toBeUndefined();
  });
});

describe('FakeKubeGateway capacity with the setup init container', () => {
  it('a run with a setup init container counts at the reservation, not double', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fake-kube-cap-setup-'));
    const gw = new FakeKubeGateway(dir, { turnMs: 50, capacity: { cpuMillicores: 2000, memoryMiB: 2048 } });
    try {
      const size = { cpuMillicores: 1000, memoryMiB: 1024 };
      const mk = (n: number): V1Job => jobFor(n, size, 'npm ci');
      expect(mk(1).spec?.template.spec?.initContainers?.map((c) => c.name)).toEqual(['setup']);
      await gw.ensureJob(mk(1));
      await gw.ensureJob(mk(2));
      await expect(gw.ensureJob(mk(3))).rejects.toThrow(
        /exceeds the cluster capacity: needs 1000m cpu and 1024Mi memory/,
      );
    } finally {
      await gw.killAll();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
