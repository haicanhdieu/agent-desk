import type { Writable } from 'node:stream';
import {
  ApiException,
  type V1ContainerState,
  type V1ContainerStatus,
  type V1Job,
  type V1Pod,
  type V1PodSpec,
} from '@kubernetes/client-node';
import { describe, expect, it, vi } from 'vitest';
import { classifyKubeError } from '../../src/kube/transient';
import {
  RealKubeGateway,
  type ExecConnector,
  type ExecSocket,
  type KubeBatchApi,
  type KubeCoreApi,
  type KubeLogApi,
} from '../../src/kube/real-gateway';
import { FakeKubeGateway } from '../../src/kube/fake-gateway';
import { buildRunJob } from '../../src/kube/job-spec';

const NS = 'agentdesk-runs';
const apiErr = (code: number) => new ApiException(code, `HTTP ${code}`, {}, {});

function mocks() {
  const batch = {
    createNamespacedJob: vi.fn(async (_: { namespace: string; body: V1Job; dryRun?: string }): Promise<V1Job> => ({})),
    deleteNamespacedJob: vi.fn(async (_: { name: string; namespace: string; propagationPolicy?: string }) => ({})),
    listNamespacedJob: vi.fn(async (_: { namespace: string; labelSelector?: string }) => ({ items: [] as V1Job[] })),
    patchNamespacedJob: vi.fn(async (_: { name: string; namespace: string; body: unknown }, __?: unknown) => ({})),
  };
  const core = {
    createNamespacedSecret: vi.fn(async (_: { namespace: string; body: unknown }) => ({})),
    readNamespacedSecret: vi.fn(async (_: { name: string; namespace: string }) => ({
      data: {} as Record<string, string>,
    })),
    deleteNamespacedSecret: vi.fn(async (_: { name: string; namespace: string }) => ({})),
    replaceNamespacedSecret: vi.fn(async (_: { name: string; namespace: string; body: unknown }) => ({})),
    listNamespacedPod: vi.fn(async (_: { namespace: string; labelSelector?: string }) => ({ items: [] as V1Pod[] })),
    listNamespacedSecret: vi.fn(async (_: { namespace: string; labelSelector?: string }) => ({
      items: [] as { metadata?: { name?: string; labels?: Record<string, string> } }[],
    })),
    createNamespacedPersistentVolumeClaim: vi.fn(async (_: { namespace: string; body: unknown }) => ({})),
    deleteNamespacedPersistentVolumeClaim: vi.fn(async (_: { name: string; namespace: string }) => ({})),
    listNamespacedPersistentVolumeClaim: vi.fn(async (_: { namespace: string; labelSelector?: string }) => ({
      items: [] as { metadata?: { name?: string; labels?: Record<string, string> } }[],
    })),
  };
  const log = { log: vi.fn() };
  const sent: Buffer[] = [];
  let onBinary: ((stream: number, data: Buffer) => boolean) | undefined;
  let closeCb: (() => void) | undefined;
  const socket: ExecSocket = {
    send: (d) => void sent.push(Buffer.from(d)),
    close: vi.fn(() => closeCb?.()),
    on: (_e, cb) => {
      closeCb = cb;
    },
  };
  const ws: ExecConnector & { path?: string } = {
    connect: vi.fn(async (path: string, cb: (stream: number, data: Buffer) => boolean) => {
      ws.path = path;
      onBinary = cb;
      return socket;
    }),
  };
  const gw = new RealKubeGateway({
    batch: batch as unknown as KubeBatchApi,
    core: core as unknown as KubeCoreApi,
    log: log as unknown as KubeLogApi,
    ws,
    namespace: NS,
  });
  return {
    gw,
    batch,
    core,
    log,
    ws,
    sent,
    emit: (s: number, d: string) => onBinary?.(s, Buffer.from(d)),
    closeSocket: () => closeCb?.(),
  };
}

describe('RealKubeGateway', () => {
  it('create calls treat 409 as success, other errors propagate', async () => {
    const m = mocks();
    m.batch.createNamespacedJob.mockRejectedValueOnce(apiErr(409));
    await m.gw.ensureJob({ metadata: { name: 'run-x' } });
    expect(m.batch.createNamespacedJob).toHaveBeenCalledWith({ namespace: NS, body: { metadata: { name: 'run-x' } } });
    m.core.createNamespacedSecret.mockRejectedValueOnce(apiErr(409));
    await m.gw.ensureSecret('run-x', { A: 'b' }, { 'agentdesk/run-id': 'x' });
    expect(m.core.createNamespacedSecret).toHaveBeenCalledWith({
      namespace: NS,
      body: {
        metadata: { name: 'run-x', namespace: NS, labels: { 'agentdesk/run-id': 'x' } },
        type: 'Opaque',
        stringData: { A: 'b' },
      },
    });
    m.batch.createNamespacedJob.mockRejectedValueOnce(apiErr(403));
    await expect(m.gw.ensureJob({ metadata: { name: 'run-x' } })).rejects.toThrow();
  });

  it('replaceSecretData reads, merges the new keys and replaces, keeping labels and resourceVersion', async () => {
    const m = mocks();
    m.core.readNamespacedSecret.mockResolvedValueOnce({
      metadata: { name: 'run-x', namespace: NS, labels: { 'agentdesk/run-id': 'x' }, resourceVersion: '7' },
      data: {
        REPO_CLONE_URL: Buffer.from('u').toString('base64'),
        'workspace-token': Buffer.from('old').toString('base64'),
      },
    } as never);
    await m.gw.replaceSecretData('run-x', { 'workspace-token': 'new' });
    expect(m.core.replaceNamespacedSecret).toHaveBeenCalledWith({
      name: 'run-x',
      namespace: NS,
      body: {
        metadata: { name: 'run-x', namespace: NS, labels: { 'agentdesk/run-id': 'x' }, resourceVersion: '7' },
        type: 'Opaque',
        data: {
          REPO_CLONE_URL: Buffer.from('u').toString('base64'),
          'workspace-token': Buffer.from('new').toString('base64'),
        },
      },
    });
  });

  it('replaceSecretData does not create a missing Secret and surfaces a conflict', async () => {
    const m = mocks();
    m.core.readNamespacedSecret.mockRejectedValueOnce(apiErr(404));
    await expect(m.gw.replaceSecretData('run-x', { a: 'b' })).rejects.toThrow();
    expect(m.core.replaceNamespacedSecret).not.toHaveBeenCalled();
    m.core.replaceNamespacedSecret.mockRejectedValueOnce(apiErr(409));
    await expect(m.gw.replaceSecretData('run-x', { a: 'b' })).rejects.toThrow();
  });

  it('delete calls treat 404 as success and delete the Job in the foreground', async () => {
    const m = mocks();
    m.batch.deleteNamespacedJob.mockRejectedValueOnce(apiErr(404));
    await m.gw.deleteJob('run-x');
    expect(m.batch.deleteNamespacedJob).toHaveBeenCalledWith({
      name: 'run-x',
      namespace: NS,
      propagationPolicy: 'Foreground',
    });
    m.core.deleteNamespacedSecret.mockRejectedValueOnce(apiErr(404));
    await m.gw.deleteSecret('run-x');
    m.core.deleteNamespacedSecret.mockRejectedValueOnce(apiErr(500));
    await expect(m.gw.deleteSecret('run-x')).rejects.toThrow();
  });

  it('patches the Job deadline with a merge patch', async () => {
    const m = mocks();
    await m.gw.setJobDeadline('run-x', 7320);
    expect(m.batch.patchNamespacedJob).toHaveBeenCalledWith(
      { name: 'run-x', namespace: NS, body: { spec: { activeDeadlineSeconds: 7320 } } },
      expect.objectContaining({ middleware: expect.any(Array) }),
    );
  });

  it('setJobDeadline: 404 resolves, 403 stays cluster-permanent, 409 is transient', async () => {
    const m = mocks();
    m.batch.patchNamespacedJob.mockRejectedValueOnce(apiErr(404));
    await expect(m.gw.setJobDeadline('run-x', 7320)).resolves.toBeUndefined();
    m.batch.patchNamespacedJob.mockRejectedValueOnce(apiErr(403));
    const refused = await m.gw.setJobDeadline('run-x', 7320).catch((e: unknown) => e);
    expect(classifyKubeError(refused)).toEqual({ kind: 'permanent', status: 403 });
    m.batch.patchNamespacedJob.mockRejectedValueOnce(apiErr(409));
    const conflict = await m.gw.setJobDeadline('run-x', 7320).catch((e: unknown) => e);
    expect(conflict).toBeInstanceOf(Error);
    expect(classifyKubeError(conflict).kind).not.toBe('permanent');
  });

  it('readSecret decodes base64 data; 404 → null', async () => {
    const m = mocks();
    m.core.readNamespacedSecret.mockResolvedValueOnce({ data: { A: Buffer.from('v').toString('base64') } });
    expect(await m.gw.readSecret('run-x')).toEqual({ A: 'v' });
    m.core.readNamespacedSecret.mockRejectedValueOnce(apiErr(404));
    expect(await m.gw.readSecret('run-x')).toBeNull();
  });

  it('getRunPod maps phase, pending reason and exit code', async () => {
    const m = mocks();
    const created = new Date('2026-11-12T10:00:00Z');
    m.core.listNamespacedPod.mockResolvedValueOnce({
      items: [
        {
          metadata: { name: 'run-x-abc', creationTimestamp: created },
          status: {
            phase: 'Pending',
            containerStatuses: [
              {
                name: 'agent',
                image: 'i',
                imageID: '',
                ready: false,
                restartCount: 0,
                state: { waiting: { reason: 'ImagePullBackOff', message: 'Back-off pulling image "i"' } },
              },
            ],
          },
        },
      ],
    });
    expect(await m.gw.getRunPod('run-x')).toEqual({
      name: 'run-x-abc',
      phase: 'Pending',
      pendingSince: created,
      reason: 'ImagePullBackOff: Back-off pulling image "i"',
      exitCode: null,
    });
    expect(m.core.listNamespacedPod).toHaveBeenCalledWith({
      namespace: NS,
      labelSelector: 'batch.kubernetes.io/job-name=run-x',
    });

    m.core.listNamespacedPod.mockResolvedValueOnce({
      items: [
        {
          metadata: { name: 'run-x-abc' },
          status: {
            phase: 'Failed',
            containerStatuses: [
              {
                name: 'agent',
                image: 'i',
                imageID: '',
                ready: false,
                restartCount: 0,
                state: { terminated: { exitCode: 2, reason: 'Error' } },
              },
            ],
          },
        },
      ],
    });
    expect(await m.gw.getRunPod('run-x')).toMatchObject({ phase: 'Failed', exitCode: 2, pendingSince: null });
    m.core.listNamespacedPod.mockResolvedValueOnce({ items: [] });
    expect(await m.gw.getRunPod('run-x')).toBeNull();
  });

  it('getRunPod reports a failed setup container: its exit code, and that the agent never ran', async () => {
    const m = mocks();
    const container = (name: string, state: object) => ({
      name,
      image: 'i',
      imageID: '',
      ready: false,
      restartCount: 0,
      state,
    });
    m.core.listNamespacedPod.mockResolvedValueOnce({
      items: [
        {
          metadata: { name: 'run-x-abc' },
          status: {
            phase: 'Failed',
            initContainerStatuses: [container('setup', { terminated: { exitCode: 78, reason: 'Error' } })],
            containerStatuses: [container('agent', { waiting: { reason: 'PodInitializing' } })],
          },
        },
      ],
    });
    expect(await m.gw.getRunPod('run-x')).toEqual({
      name: 'run-x-abc',
      phase: 'Failed',
      pendingSince: null,
      reason: 'Error',
      exitCode: 78,
      setup: 'started',
      agentNeverRan: true,
    });
  });

  it('listRunJobs reads the agentdesk labels and skips Jobs without them', async () => {
    const m = mocks();
    m.batch.listNamespacedJob.mockResolvedValueOnce({
      items: [
        {
          metadata: {
            name: 'run-a',
            labels: { 'agentdesk/run-id': 'a', 'agentdesk/org-id': 'o', 'agentdesk/project-id': 'p' },
          },
        },
        { metadata: { name: 'run-b', labels: { 'agentdesk/run-id': 'b' } } },
      ],
    });
    expect(await m.gw.listRunJobs()).toEqual([{ jobName: 'run-a', runId: 'a', orgId: 'o', projectId: 'p' }]);
    expect(m.batch.listNamespacedJob).toHaveBeenCalledWith({ namespace: NS, labelSelector: 'agentdesk/run-id' });
  });

  it('listSetupTestJobs selects by the kind label and reads the agentdesk labels', async () => {
    const m = mocks();
    m.batch.listNamespacedJob.mockResolvedValueOnce({
      items: [
        {
          metadata: {
            name: 'setup-test-a',
            labels: {
              'agentdesk/kind': 'setup-test',
              'agentdesk/setup-test-id': 'a',
              'agentdesk/org-id': 'o',
              'agentdesk/project-id': 'p',
            },
          },
        },
        { metadata: { name: 'setup-test-b', labels: { 'agentdesk/kind': 'setup-test' } } },
      ],
    });
    expect(await m.gw.listSetupTestJobs()).toEqual([
      { jobName: 'setup-test-a', setupTestId: 'a', orgId: 'o', projectId: 'p' },
    ]);
    expect(m.batch.listNamespacedJob).toHaveBeenCalledWith({
      namespace: NS,
      labelSelector: 'agentdesk/kind=setup-test',
    });
  });

  it('listRunSecrets reads the agentdesk labels of Secrets', async () => {
    const m = mocks();
    m.core.listNamespacedSecret.mockResolvedValueOnce({
      items: [
        {
          metadata: {
            name: 'run-a',
            labels: { 'agentdesk/run-id': 'a', 'agentdesk/org-id': 'o', 'agentdesk/project-id': 'p' },
          },
        },
        { metadata: { name: 'other', labels: { 'agentdesk/run-id': 'b' } } },
      ],
    });
    expect(await m.gw.listRunSecrets()).toEqual([{ secretName: 'run-a', runId: 'a', orgId: 'o', projectId: 'p' }]);
    expect(m.core.listNamespacedSecret).toHaveBeenCalledWith({ namespace: NS, labelSelector: 'agentdesk/run-id' });
  });

  it('listSetupTestSecrets reads the setup-test labels of Secrets and ignores run Secrets', async () => {
    const m = mocks();
    m.core.listNamespacedSecret.mockResolvedValueOnce({
      items: [
        {
          metadata: {
            name: 'setup-test-a',
            labels: {
              'agentdesk/kind': 'setup-test',
              'agentdesk/setup-test-id': 'a',
              'agentdesk/org-id': 'o',
              'agentdesk/project-id': 'p',
            },
          },
        },
        { metadata: { name: 'setup-test-b', labels: { 'agentdesk/kind': 'setup-test' } } },
      ],
    });
    expect(await m.gw.listSetupTestSecrets()).toEqual([
      { secretName: 'setup-test-a', setupTestId: 'a', orgId: 'o', projectId: 'p' },
    ]);
    expect(m.core.listNamespacedSecret).toHaveBeenCalledWith({
      namespace: NS,
      labelSelector: 'agentdesk/kind=setup-test',
    });
  });

  it('streamLogs yields whole lines from the followed log and stops on abort', async () => {
    const m = mocks();
    let sink: Writable | undefined;
    const abort = vi.fn();
    m.log.log.mockImplementation(async (_ns: string, _pod: string, _c: string, w: Writable) => {
      sink = w;
      return { abort } as unknown as AbortController;
    });
    const ac = new AbortController();
    const lines: string[] = [];
    const done = (async () => {
      for await (const l of m.gw.streamLogs('run-x-abc', ac.signal)) lines.push(l);
    })();
    await vi.waitFor(() => expect(sink).toBeDefined());
    expect(m.log.log).toHaveBeenCalledWith(NS, 'run-x-abc', 'agent', expect.anything(), { follow: true });
    sink?.write('agentdesk: session st');
    sink?.write('arted\r\nagentdesk: turn finished\n');
    await vi.waitFor(() => expect(lines).toEqual(['agentdesk: session started', 'agentdesk: turn finished']));
    ac.abort();
    await done;
    expect(abort).toHaveBeenCalled();
  });

  it('streamLogs reads the container it is given, the agent container by default', async () => {
    const m = mocks();
    m.log.log.mockImplementation(async (_ns: string, _pod: string, _c: string, w: Writable) => {
      w.end('one\n');
      return { abort: vi.fn() } as unknown as AbortController;
    });
    const lines: string[] = [];
    for await (const l of m.gw.streamLogs('run-x-abc', new AbortController().signal, 'setup')) lines.push(l);
    expect(lines).toEqual(['one']);
    expect(m.log.log).toHaveBeenCalledWith(NS, 'run-x-abc', 'setup', expect.anything(), { follow: true });
    for await (const l of m.gw.streamLogs('run-x-abc', new AbortController().signal)) void l;
    expect(m.log.log).toHaveBeenLastCalledWith(NS, 'run-x-abc', 'agent', expect.anything(), { follow: true });
  });

  it('getRunPod reports the setup container: pending, started, or none', async () => {
    const m = mocks();
    const cs = (state: Record<string, unknown>) => ({
      name: 'setup',
      image: 'i',
      imageID: '',
      ready: false,
      restartCount: 0,
      state,
    });
    const pod = (initStatuses: ReturnType<typeof cs>[] | undefined, withSpec: boolean): V1Pod => ({
      metadata: { name: 'run-x-abc' },
      spec: withSpec ? { containers: [{ name: 'agent' }], initContainers: [{ name: 'setup' }] } : { containers: [] },
      status: { phase: 'Pending', ...(initStatuses ? { initContainerStatuses: initStatuses } : {}) },
    });
    m.core.listNamespacedPod.mockResolvedValueOnce({ items: [pod(undefined, true)] });
    expect((await m.gw.getRunPod('run-x'))?.setup).toBe('pending');
    m.core.listNamespacedPod.mockResolvedValueOnce({ items: [pod([cs({ waiting: {} })], true)] });
    expect((await m.gw.getRunPod('run-x'))?.setup).toBe('pending');
    m.core.listNamespacedPod.mockResolvedValueOnce({
      items: [pod([cs({ running: { startedAt: new Date() } })], true)],
    });
    const running = await m.gw.getRunPod('run-x');
    expect(running?.setup).toBe('started');
    m.core.listNamespacedPod.mockResolvedValueOnce({
      items: [pod([cs({ running: { startedAt: new Date() } })], true)],
    });
    expect((await m.gw.getRunPod('run-x'))?.setupRunning).toBe(true);
    m.core.listNamespacedPod.mockResolvedValueOnce({ items: [pod([cs({ terminated: { exitCode: 0 } })], true)] });
    const ended = await m.gw.getRunPod('run-x');
    expect(ended?.setup).toBe('started');
    expect(ended?.setupRunning).toBeUndefined();
    m.core.listNamespacedPod.mockResolvedValueOnce({ items: [pod(undefined, false)] });
    expect((await m.gw.getRunPod('run-x'))?.setup).toBeUndefined();
  });

  it('getRunPod reports why a pending setup container waits, not the agent container behind it', async () => {
    const m = mocks();
    const status = (name: string, waiting: Record<string, string>) => ({
      name,
      image: 'i',
      imageID: '',
      ready: false,
      restartCount: 0,
      state: { waiting },
    });
    m.core.listNamespacedPod.mockResolvedValueOnce({
      items: [
        {
          metadata: { name: 'run-x-abc' },
          spec: { containers: [{ name: 'agent' }], initContainers: [{ name: 'setup' }] },
          status: {
            phase: 'Pending',
            initContainerStatuses: [status('setup', { reason: 'ImagePullBackOff', message: 'no such image' })],
            containerStatuses: [status('agent', { reason: 'PodInitializing' })],
          },
        },
      ],
    });
    expect((await m.gw.getRunPod('run-x'))?.reason).toBe('ImagePullBackOff: no such image');
  });

  it('exec uses the exec endpoint, stdin on channel 0, resize on channel 4 and status on channel 3', async () => {
    const m = mocks();
    const s = await m.gw.exec('run-x-abc', ['tmux', 'attach', '-t', 'agent'], { tty: true });
    expect(m.ws.path).toBe(
      `/api/v1/namespaces/${NS}/pods/run-x-abc/exec?command=tmux&command=attach&command=-t&command=agent` +
        '&container=agent&stdin=true&stdout=true&stderr=true&tty=true',
    );
    const got: string[] = [];
    s.onData((d) => got.push(Buffer.from(d).toString()));
    m.emit(1, 'screen');
    m.emit(2, 'err');
    expect(got).toEqual(['screen', 'err']);
    s.write(new TextEncoder().encode('ls\r'));
    s.resize(120, 40);
    expect(m.sent[0]?.[0]).toBe(0);
    expect(m.sent[0]?.subarray(1).toString()).toBe('ls\r');
    expect(m.sent[1]?.[0]).toBe(4);
    expect(JSON.parse(m.sent[1]?.subarray(1).toString() ?? '')).toEqual({ Width: 120, Height: 40 });
    const codes: number[] = [];
    s.onClose((c) => codes.push(c));
    m.emit(
      3,
      JSON.stringify({
        status: 'Failure',
        details: { causes: [{ reason: 'ExitCode', message: '7' }] },
      }),
    );
    m.closeSocket();
    expect(codes).toEqual([7]);
  });

  it('exec status "executable file not found" → close code 127 (EXEC_NOT_FOUND)', async () => {
    // Hand-written from the runc (containerd) error text; not recorded from a real cluster.
    const m = mocks();
    const s = await m.gw.exec('p', ['agentdesk-attach', '123e4567-e89b-42d3-a456-426614174000'], { tty: true });
    const codes: number[] = [];
    s.onClose((c) => codes.push(c));
    m.emit(
      3,
      JSON.stringify({
        status: 'Failure',
        message:
          'Internal error occurred: error executing command in container: failed to exec in container: failed to start exec: OCI runtime exec failed: exec failed: unable to start container process: exec: "agentdesk-attach": executable file not found in $PATH: unknown',
        reason: 'InternalError',
        code: 500,
      }),
    );
    m.closeSocket();
    expect(codes).toEqual([127]);
  });

  it('exec status with the crun/CRI-O wording (the file name sits inside the phrase) → close code 127', async () => {
    const m = mocks();
    const s = await m.gw.exec('p', ['agentdesk-attach'], { tty: true });
    const codes: number[] = [];
    s.onClose((c) => codes.push(c));
    m.emit(
      3,
      JSON.stringify({
        status: 'Failure',
        message:
          'command terminated with non-zero exit code: error executing command in container: executable file `agentdesk-attach` not found in $PATH: No such file or directory: OCI runtime attempted to invoke a command that was not found',
        reason: 'InternalError',
        code: 500,
      }),
    );
    m.closeSocket();
    expect(codes).toEqual([127]);
  });

  it('exec status with an ExitCode cause of 127 → close code 127', async () => {
    const m = mocks();
    const s = await m.gw.exec('p', ['x'], { tty: false });
    const codes: number[] = [];
    s.onClose((c) => codes.push(c));
    m.emit(3, JSON.stringify({ status: 'Failure', details: { causes: [{ reason: 'ExitCode', message: '127' }] } }));
    m.closeSocket();
    expect(codes).toEqual([127]);
  });

  it('exec status failure without an ExitCode cause or a not-found message → close code 1', async () => {
    const m = mocks();
    const s = await m.gw.exec('p', ['x'], { tty: false });
    const codes: number[] = [];
    s.onClose((c) => codes.push(c));
    m.emit(3, JSON.stringify({ status: 'Failure', message: 'boom', reason: 'InternalError' }));
    m.closeSocket();
    expect(codes).toEqual([1]);
  });

  it('exec status Success → close code 0', async () => {
    const m = mocks();
    const s = await m.gw.exec('p', ['tmux', 'kill-session', '-t', 'agent'], { tty: false });
    const codes: number[] = [];
    s.onClose((c) => codes.push(c));
    m.emit(3, JSON.stringify({ status: 'Success' }));
    m.closeSocket();
    expect(codes).toEqual([0]);
    expect(m.ws.path).toContain('tty=false');
  });
});

describe('RealKubeGateway volume claims', () => {
  const labels = { 'agentdesk/run-id': 'x', 'agentdesk/org-id': 'o', 'agentdesk/project-id': 'p' };

  it('ensureVolumeClaim creates a ReadWriteOnce claim with the size, labels and storage class; 409 is success', async () => {
    const m = mocks();
    await m.gw.ensureVolumeClaim('run-x', { size: '4Gi', storageClass: 'agentdesk-run-volumes' }, labels);
    expect(m.core.createNamespacedPersistentVolumeClaim).toHaveBeenCalledWith({
      namespace: NS,
      body: {
        metadata: { name: 'run-x', namespace: NS, labels },
        spec: {
          accessModes: ['ReadWriteOnce'],
          resources: { requests: { storage: '4Gi' } },
          storageClassName: 'agentdesk-run-volumes',
        },
      },
    });
    m.core.createNamespacedPersistentVolumeClaim.mockRejectedValueOnce(apiErr(409));
    await m.gw.ensureVolumeClaim('run-x', { size: '4Gi' }, labels);
    m.core.createNamespacedPersistentVolumeClaim.mockRejectedValueOnce(apiErr(403));
    await expect(m.gw.ensureVolumeClaim('run-x', { size: '4Gi' }, labels)).rejects.toThrow();
  });

  it('ensureVolumeClaim leaves storageClassName out when none is given', async () => {
    const m = mocks();
    await m.gw.ensureVolumeClaim('run-x', { size: '4Gi' }, labels);
    const call = m.core.createNamespacedPersistentVolumeClaim.mock.calls[0]?.[0];
    expect(JSON.stringify(call?.body)).not.toContain('storageClassName');
  });

  it('deleteVolumeClaim treats 404 as success, other errors propagate', async () => {
    const m = mocks();
    m.core.deleteNamespacedPersistentVolumeClaim.mockRejectedValueOnce(apiErr(404));
    await m.gw.deleteVolumeClaim('run-x');
    expect(m.core.deleteNamespacedPersistentVolumeClaim).toHaveBeenCalledWith({ name: 'run-x', namespace: NS });
    m.core.deleteNamespacedPersistentVolumeClaim.mockRejectedValueOnce(apiErr(500));
    await expect(m.gw.deleteVolumeClaim('run-x')).rejects.toThrow();
  });

  it('listRunVolumeClaims selects by the run label and skips claims without all run labels', async () => {
    const m = mocks();
    m.core.listNamespacedPersistentVolumeClaim.mockResolvedValueOnce({
      items: [
        { metadata: { name: 'run-x', labels } },
        { metadata: { name: 'run-y', labels: { 'agentdesk/run-id': 'y' } } },
        { metadata: { labels } },
      ],
    });
    expect(await m.gw.listRunVolumeClaims()).toEqual([{ name: 'run-x', runId: 'x', orgId: 'o', projectId: 'p' }]);
    expect(m.core.listNamespacedPersistentVolumeClaim).toHaveBeenCalledWith({
      namespace: NS,
      labelSelector: 'agentdesk/run-id',
    });
  });
});

describe('RealKubeGateway lock states', () => {
  const POD_LIMITS = { limits: { cpu: '2', memory: '4Gi' } };
  const T1 = new Date('2026-12-27T10:00:00Z');
  const T2 = new Date('2026-12-27T10:01:00Z');

  const status = (
    name: string,
    state: V1ContainerState,
    extra: Partial<V1ContainerStatus> = {},
  ): V1ContainerStatus => ({
    name,
    image: 'i',
    imageID: '',
    ready: false,
    restartCount: 0,
    state,
    ...extra,
  });
  const initializing = { waiting: { reason: 'PodInitializing' } };

  function lockedPod(
    init: V1ContainerStatus[],
    opts: { phase?: string; agent?: V1ContainerState; spec?: Partial<V1PodSpec> } = {},
  ): V1Pod {
    return {
      metadata: { name: 'run-x-abc' },
      spec: {
        resources: POD_LIMITS,
        initContainers: [{ name: 'gateway' }, { name: 'fetch-tools' }, { name: 'setup' }],
        containers: [{ name: 'agent' }],
        ...opts.spec,
      },
      status: {
        phase: opts.phase ?? 'Pending',
        initContainerStatuses: init,
        containerStatuses: [status('agent', opts.agent ?? initializing)],
      },
    };
  }

  async function read(pod: V1Pod) {
    const m = mocks();
    m.core.listNamespacedPod.mockResolvedValueOnce({ items: [pod] });
    return m.gw.getRunPod('run-x');
  }

  const job: V1Job = {
    metadata: { name: 'run-x' },
    spec: { template: { spec: { resources: POD_LIMITS, containers: [{ name: 'agent' }] } } },
  };

  it('a dry run that drops spec.resources is noticed', async () => {
    const m = mocks();
    m.batch.createNamespacedJob.mockResolvedValueOnce({
      spec: { template: { spec: { containers: [{ name: 'agent' }] } } },
    });
    expect(await m.gw.keepsPodResources(job)).toBe(false);
    m.batch.createNamespacedJob.mockResolvedValueOnce(job);
    expect(await m.gw.keepsPodResources(job)).toBe(true);
    expect(m.batch.createNamespacedJob.mock.calls).toEqual([
      [{ namespace: NS, body: job, dryRun: 'All' }],
      [{ namespace: NS, body: job, dryRun: 'All' }],
    ]);
  });

  it("a mixed pod's dropped limit is found", async () => {
    const mixed = buildRunJob({
      runId: '11111111-1111-4111-8111-111111111111',
      orgId: '22222222-2222-4222-8222-222222222222',
      projectId: '33333333-3333-4333-8333-333333333333',
      image: 'i',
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
      setupTimeoutSeconds: 600,
      setupScript: 'npm ci',
      pod: {
        cpuRequest: '250m',
        cpuLimit: '2',
        memoryRequest: '256Mi',
        memoryLimit: '3Gi',
        ephemeralStorageLimit: '1Gi',
        workspaceSizeLimit: '1Gi',
      },
      broker: { placeholderEnv: [] },
      locked: { allowCidrs: '', profiles: { agent: 'agent' } },
    });
    const spec = mixed.spec?.template.spec;
    expect(spec?.initContainers?.find((c) => c.name === 'setup')?.command).toBeUndefined();
    const withoutResources = { ...spec, containers: spec?.containers ?? [], resources: undefined };
    const m = mocks();
    m.batch.createNamespacedJob.mockResolvedValueOnce({ spec: { template: { spec: withoutResources } } });
    expect(await m.gw.keepsPodResources(mixed)).toBe(false);
    m.batch.createNamespacedJob.mockResolvedValueOnce(mixed);
    expect(await m.gw.keepsPodResources(mixed)).toBe(true);
  });

  it('a dry run of a Job that already exists passes; another error propagates', async () => {
    const m = mocks();
    m.batch.createNamespacedJob.mockRejectedValueOnce(apiErr(409));
    expect(await m.gw.keepsPodResources(job)).toBe(true);
    m.batch.createNamespacedJob.mockRejectedValueOnce(apiErr(403));
    await expect(m.gw.keepsPodResources(job)).rejects.toThrow();
  });

  it('the fake cluster keeps spec.resources, having none to drop it', async () => {
    expect(await new FakeKubeGateway('/nonexistent/fake-kube').keepsPodResources(job)).toBe(true);
  });

  it('a pod whose container got its own memory limit', async () => {
    const limited = { resources: { limits: { memory: '1Gi' } } };
    for (const spec of [
      { initContainers: [{ name: 'gateway', ...limited }, { name: 'setup' }] },
      { initContainers: [{ name: 'gateway' }, { name: 'setup', ...limited }] },
      { containers: [{ name: 'agent', ...limited }] },
      { resources: undefined },
      { resources: { limits: { cpu: '2' } } },
    ]) {
      expect((await read(lockedPod([], { spec })))?.lock?.limitDropped).toBe(true);
    }
    const right = await read(
      lockedPod([], { spec: { containers: [{ name: 'agent', resources: { requests: { memory: '1Gi' } } }] } }),
    );
    expect(right?.lock).toEqual({ lastStepAt: null });
  });

  it('a node without the room profile', async () => {
    const message =
      'cannot load seccomp profile "/var/lib/kubelet/seccomp/agentdesk/room.json": no such file or directory';
    const waiting = (name: string, reason: string, text: string) =>
      status(name, { waiting: { reason, message: text } });
    const setup = await read(lockedPod([waiting('setup', 'CreateContainerError', message)]));
    expect(setup?.lock?.failed).toBe('profile');
    const resume = await read(lockedPod([], { agent: { waiting: { reason: 'CreateContainerError', message } } }));
    expect(resume?.lock?.failed).toBe('profile');
    const other = await read(lockedPod([waiting('setup', 'CreateContainerError', 'no such secret')]));
    expect(other?.lock).toEqual({ lastStepAt: null });
    const pull = await read(lockedPod([waiting('setup', 'ImagePullBackOff', 'Back-off pulling image')]));
    expect(pull?.lock).toEqual({ lastStepAt: null });
  });

  it('a failed gateway or tool step is a failed start', async () => {
    const started = status('gateway', { running: { startedAt: T1 } }, { started: true });
    const exit1 = { terminated: { exitCode: 1, reason: 'Error' } };
    const tools = await read(lockedPod([started, status('fetch-tools', exit1)], { phase: 'Failed' }));
    expect(tools).toMatchObject({ name: 'run-x-abc', phase: 'Failed', lock: { failed: 'tools' } });
    for (const gateway of [
      status('gateway', { waiting: { reason: 'CrashLoopBackOff' } }, { started: false, lastState: exit1 }),
      status('gateway', { running: { startedAt: T2 } }, { started: false, restartCount: 1, lastState: exit1 }),
      status('gateway', exit1, { started: false }),
    ]) {
      const pod = await read(lockedPod([gateway, status('setup', initializing)]));
      expect(pod?.lock).toEqual({ lastStepAt: null, failed: 'gateway' });
    }
  });

  it('a gateway that restarts or ends after the pod got past it has not failed', async () => {
    const ended = status('gateway', { terminated: { exitCode: 143 } }, { started: false });
    for (const pod of [
      lockedPod([ended], { phase: 'Running', agent: { running: { startedAt: T2 } } }),
      lockedPod([ended], { phase: 'Failed', agent: { terminated: { exitCode: 1 } } }),
      lockedPod([ended, status('setup', { terminated: { exitCode: 78 } })], { phase: 'Failed' }),
    ]) {
      expect((await read(pod))?.lock?.failed).toBeUndefined();
    }
  });

  it('the last finished step', async () => {
    const gateway = status('gateway', { running: { startedAt: T1 } }, { started: true });
    const fetched = status('fetch-tools', { terminated: { exitCode: 0, finishedAt: T2 } });
    expect((await read(lockedPod([gateway, fetched])))?.lock?.lastStepAt).toEqual(T2);
    expect((await read(lockedPod([gateway])))?.lock?.lastStepAt).toEqual(T1);
    const probing = status('gateway', { running: { startedAt: T1 } }, { started: false });
    expect((await read(lockedPod([probing])))?.lock?.lastStepAt).toBeNull();
  });

  it('a locked pod reports why the gateway waits, not the containers behind it', async () => {
    const pod = await read(
      lockedPod([
        status('gateway', { waiting: { reason: 'ImagePullBackOff', message: 'no such image' } }),
        status('fetch-tools', initializing),
        status('setup', initializing),
      ]),
    );
    expect(pod?.reason).toBe('ImagePullBackOff: no such image');
  });

  it('a pod without a gateway container has no lock', async () => {
    const pod = await read({
      metadata: { name: 'run-x-abc' },
      spec: { containers: [{ name: 'agent', resources: { limits: { memory: '1Gi' } } }] },
      status: { phase: 'Running' },
    });
    expect(pod).toEqual({ name: 'run-x-abc', phase: 'Running', pendingSince: null, reason: null, exitCode: null });
  });
});
