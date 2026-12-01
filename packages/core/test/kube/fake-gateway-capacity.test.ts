import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeKubeGateway } from '../../src/kube/fake-gateway';
import { buildRunJob } from '../../src/kube/job-spec';

const ORG = '22222222-2222-4222-8222-222222222222';
const PROJECT = '33333333-3333-4333-8333-333333333333';
const idOf = (n: number) => `1111111${n}-1111-4111-8111-111111111111`;

const jobFor = (n: number, size: { cpuMillicores: number; memoryMiB: number }) =>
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
    setupScript: null,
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
