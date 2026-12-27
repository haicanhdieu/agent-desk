import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import type { Writable } from 'node:stream';
import { z } from 'zod';
import {
  BatchV1Api,
  CoreV1Api,
  KubeConfig,
  PatchStrategy,
  setHeaderOptions,
  type V1ContainerStatus,
  type V1Pod,
} from '@kubernetes/client-node';
// Not re-exported from the package index; the package has no exports map, so the deep path is stable for v2.
import { WebSocketHandler } from '@kubernetes/client-node/dist/web-socket-handler.js';
import {
  FETCH_TOOLS_CONTAINER,
  GATEWAY_CONTAINER,
  ROOM_SECCOMP_PROFILE,
  RUN_CONTAINER,
  RUN_LABELS,
  SETUP_TEST_KIND,
  SETUP_TEST_LABELS,
  kubeStatusOf,
  EXEC_NOT_FOUND,
  runRefFromLabels,
  setupTestRefFromLabels,
  type ExecSession,
  type KubeGateway,
  type PodLock,
  type RunJobRef,
  type RunPod,
  type RunPodPhase,
  type RunSecretRef,
  type RunVolumeRef,
  type SetupTestJobRef,
  type SetupTestSecretRef,
  type V1Job,
} from './gateway';
import { FollowLog } from './follow-log';
import { SETUP_CONTAINER } from './job-spec';

/** Slices of the generated clients this gateway uses (object-parameter style of @kubernetes/client-node v2). */
export type KubeBatchApi = Pick<
  BatchV1Api,
  'createNamespacedJob' | 'deleteNamespacedJob' | 'listNamespacedJob' | 'patchNamespacedJob'
>;
export type KubeCoreApi = Pick<
  CoreV1Api,
  | 'createNamespacedSecret'
  | 'readNamespacedSecret'
  | 'replaceNamespacedSecret'
  | 'deleteNamespacedSecret'
  | 'listNamespacedPod'
  | 'listNamespacedSecret'
  | 'createNamespacedPersistentVolumeClaim'
  | 'deleteNamespacedPersistentVolumeClaim'
  | 'listNamespacedPersistentVolumeClaim'
>;
/** The one call the gateway makes: follow a container's log into `stream` (the options-only form of `Log.log`). */
export type KubeLogApi = Pick<FollowLog, 'log'>;

/** The part of a WebSocket the exec session needs (the `ws` socket satisfies it). */
export interface ExecSocket {
  send(data: Buffer): void;
  close(): void;
  on(event: 'close', cb: () => void): void;
}

/** Opens an exec WebSocket (subprotocol `v5.channel.k8s.io`) and hands every binary frame to `onFrame`. */
export interface ExecConnector {
  connect(path: string, onFrame: (stream: number, data: Buffer) => boolean): Promise<ExecSocket>;
}

export interface RealKubeDeps {
  batch: KubeBatchApi;
  core: KubeCoreApi;
  log: KubeLogApi;
  ws: ExecConnector;
  namespace: string;
}

const STDIN = 0;
const STATUS = 3;
const RESIZE = 4;
const JOB_NAME_LABEL = 'batch.kubernetes.io/job-name';

const ExecStatus = z.object({
  status: z.string().optional(),
  message: z.string().optional(),
  details: z
    .object({ causes: z.array(z.object({ reason: z.string().optional(), message: z.string().optional() })).optional() })
    .optional(),
});

const ignore =
  (...codes: number[]) =>
  (err: unknown): void => {
    const code = kubeStatusOf(err);
    if (code === undefined || !codes.includes(code)) throw err;
  };

function toPhase(p: string | undefined): RunPodPhase {
  return p === 'Pending' || p === 'Running' || p === 'Succeeded' || p === 'Failed' ? p : 'Unknown';
}

/** The `setup` init container of a pod: absent when it has none; `started` once it runs or ended (its log is readable). */
function setupStatus(pod: V1Pod): RunPod['setup'] {
  const status = pod.status?.initContainerStatuses?.find((c) => c.name === SETUP_CONTAINER);
  if (status) return status.state?.running || status.state?.terminated ? 'started' : 'pending';
  return pod.spec?.initContainers?.some((c) => c.name === SETUP_CONTAINER) ? 'pending' : undefined;
}

/**
 * What the waiting message of a container holds when the node has no room profile. Assumed, not tried: check it on a real
 * cluster with docs/runbooks/network-access-cluster-check.md. The waiting reason is not matched.
 */
const MISSING_PROFILE_MESSAGE_PARTS = ['seccomp', ROOM_SECCOMP_PROFILE] as const;

const initStatus = (pod: V1Pod, name: string): V1ContainerStatus | undefined =>
  pod.status?.initContainerStatuses?.find((c) => c.name === name);

function lockFailure(pod: V1Pod): PodLock['failed'] {
  const init = pod.status?.initContainerStatuses ?? [];
  const main = pod.status?.containerStatuses ?? [];
  const missingProfile = [...init, ...main].some((c) => {
    const message = c.state?.waiting?.message;
    return message !== undefined && MISSING_PROFILE_MESSAGE_PARTS.every((part) => message.includes(part));
  });
  if (missingProfile) return 'profile';
  const toolsEnd = initStatus(pod, FETCH_TOOLS_CONTAINER)?.state?.terminated;
  if (toolsEnd && toolsEnd.exitCode !== 0) return 'tools';
  // Once a later container ran, the gateway had passed its probe: a restart or the end of the pod is not a failed start.
  const past = [...init, ...main].some(
    (c) => c.name !== GATEWAY_CONTAINER && (c.state?.running || c.state?.terminated),
  );
  const gateway = initStatus(pod, GATEWAY_CONTAINER);
  if (past || !gateway || gateway.started) return undefined;
  const end = gateway.state?.terminated ?? gateway.lastState?.terminated;
  const crashed = gateway.state?.waiting?.reason === 'CrashLoopBackOff' || (end !== undefined && end.exitCode !== 0);
  return crashed ? 'gateway' : undefined;
}

/** The lock of a pod with a `gateway` container; undefined for any other pod. */
function podLock(pod: V1Pod): PodLock | undefined {
  const spec = pod.spec;
  if (!spec?.initContainers?.some((c) => c.name === GATEWAY_CONTAINER)) return undefined;
  const gateway = initStatus(pod, GATEWAY_CONTAINER);
  const toolsEnd = initStatus(pod, FETCH_TOOLS_CONTAINER)?.state?.terminated;
  // Kubernetes gives no time for a passed probe: the gateway's own start is the closest one.
  const steps = [
    gateway?.started ? gateway.state?.running?.startedAt : undefined,
    toolsEnd?.exitCode === 0 ? toolsEnd.finishedAt : undefined,
  ].flatMap((at) => (at ? [at.getTime()] : []));
  const limited = [GATEWAY_CONTAINER, SETUP_CONTAINER, RUN_CONTAINER];
  const ownLimit = [...spec.initContainers, ...spec.containers].some(
    (c) => limited.includes(c.name) && c.resources?.limits?.['memory'] !== undefined,
  );
  const failed = lockFailure(pod);
  return {
    lastStepAt: steps.length > 0 ? new Date(Math.max(...steps)) : null,
    ...(failed ? { failed } : {}),
    ...(ownLimit || spec.resources?.limits?.['memory'] === undefined ? { limitDropped: true as const } : {}),
  };
}

/** The first start step of a locked pod with a cause of its own: the containers behind it only read "PodInitializing". */
function lockedStepWaiting(pod: V1Pod): V1ContainerStatus | undefined {
  return [GATEWAY_CONTAINER, FETCH_TOOLS_CONTAINER, SETUP_CONTAINER]
    .map((name) => initStatus(pod, name))
    .find((c) => c?.state?.waiting?.reason && c.state.waiting.reason !== 'PodInitializing');
}

function waitingReason(pod: V1Pod, cs: V1ContainerStatus | undefined): string | null {
  const w = cs?.state?.waiting;
  if (w?.reason) return w.message ? `${w.reason}: ${w.message}` : w.reason;
  const cond = pod.status?.conditions?.find((c) => c.type === 'PodScheduled' && c.status === 'False');
  if (cond) return cond.message ?? cond.reason ?? 'Unschedulable';
  return pod.status?.reason ?? null;
}

/** Real Kubernetes (KUBE_MODE=kubeconfig|incluster), namespace `RUNS_NAMESPACE`. */
export class RealKubeGateway implements KubeGateway {
  constructor(private readonly deps: RealKubeDeps) {}

  private get ns(): string {
    return this.deps.namespace;
  }

  async ensureSecret(name: string, data: Record<string, string>, labels: Record<string, string>): Promise<void> {
    await this.deps.core
      .createNamespacedSecret({
        namespace: this.ns,
        body: { metadata: { name, namespace: this.ns, labels }, type: 'Opaque', stringData: data },
      })
      .then(() => undefined, ignore(409));
  }

  async replaceSecretData(name: string, data: Record<string, string>): Promise<void> {
    const cur = await this.deps.core.readNamespacedSecret({ name, namespace: this.ns });
    const merged: Record<string, string> = { ...cur.data };
    for (const [k, v] of Object.entries(data)) merged[k] = Buffer.from(v, 'utf8').toString('base64');
    await this.deps.core.replaceNamespacedSecret({
      name,
      namespace: this.ns,
      body: {
        metadata: {
          name,
          namespace: this.ns,
          labels: cur.metadata?.labels,
          resourceVersion: cur.metadata?.resourceVersion,
        },
        type: 'Opaque',
        data: merged,
      },
    });
  }

  async readSecret(name: string): Promise<Record<string, string> | null> {
    try {
      const s = await this.deps.core.readNamespacedSecret({ name, namespace: this.ns });
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(s.data ?? {})) out[k] = Buffer.from(v, 'base64').toString('utf8');
      return out;
    } catch (err) {
      if (kubeStatusOf(err) === 404) return null;
      throw err;
    }
  }

  async deleteSecret(name: string): Promise<void> {
    await this.deps.core.deleteNamespacedSecret({ name, namespace: this.ns }).then(() => undefined, ignore(404));
  }

  async ensureVolumeClaim(
    name: string,
    spec: { size: string; storageClass?: string },
    labels: Record<string, string>,
  ): Promise<void> {
    await this.deps.core
      .createNamespacedPersistentVolumeClaim({
        namespace: this.ns,
        body: {
          metadata: { name, namespace: this.ns, labels },
          spec: {
            accessModes: ['ReadWriteOnce'],
            resources: { requests: { storage: spec.size } },
            ...(spec.storageClass ? { storageClassName: spec.storageClass } : {}),
          },
        },
      })
      .then(() => undefined, ignore(409));
  }

  async deleteVolumeClaim(name: string): Promise<void> {
    await this.deps.core
      .deleteNamespacedPersistentVolumeClaim({ name, namespace: this.ns })
      .then(() => undefined, ignore(404));
  }

  async listRunVolumeClaims(): Promise<RunVolumeRef[]> {
    const list = await this.deps.core.listNamespacedPersistentVolumeClaim({
      namespace: this.ns,
      labelSelector: RUN_LABELS.runId,
    });
    const out: RunVolumeRef[] = [];
    for (const claim of list.items) {
      const ref = runRefFromLabels(claim.metadata?.labels);
      const name = claim.metadata?.name;
      if (name && ref) out.push({ name, ...ref });
    }
    return out;
  }

  async ensureJob(spec: V1Job): Promise<void> {
    await this.deps.batch.createNamespacedJob({ namespace: this.ns, body: spec }).then(() => undefined, ignore(409));
  }

  async keepsPodResources(spec: V1Job): Promise<boolean> {
    try {
      const job = await this.deps.batch.createNamespacedJob({ namespace: this.ns, body: spec, dryRun: 'All' });
      return job.spec?.template.spec?.resources !== undefined;
    } catch (err) {
      // The Job is there already (a retry): it passed this check, and its pod's `lock` is checked when read.
      if (kubeStatusOf(err) === 409) return true;
      throw err;
    }
  }

  async setJobDeadline(jobName: string, seconds: number): Promise<void> {
    try {
      await this.deps.batch.patchNamespacedJob(
        { name: jobName, namespace: this.ns, body: { spec: { activeDeadlineSeconds: seconds } } },
        setHeaderOptions('Content-Type', PatchStrategy.MergePatch),
      );
    } catch (err) {
      const status = kubeStatusOf(err);
      if (status === 404) return;
      // The patch carries no resourceVersion, so a conflict is a passing one: a plain error, which callers retry.
      if (status === 409) throw new Error('job deadline patch conflict', { cause: err });
      throw err;
    }
  }

  async getRunPod(jobName: string): Promise<RunPod | null> {
    const list = await this.deps.core.listNamespacedPod({
      namespace: this.ns,
      labelSelector: `${JOB_NAME_LABEL}=${jobName}`,
    });
    // backoffLimit 0: at most one pod; take the newest if the API ever shows more.
    const pod = [...list.items].sort(
      (a, b) => (b.metadata?.creationTimestamp?.getTime() ?? 0) - (a.metadata?.creationTimestamp?.getTime() ?? 0),
    )[0];
    if (!pod?.metadata?.name) return null;
    const phase = toPhase(pod.status?.phase);
    const cs = pod.status?.containerStatuses?.find((c) => c.name === RUN_CONTAINER);
    const setup = setupStatus(pod);
    const setupCs = pod.status?.initContainerStatuses?.find((c) => c.name === SETUP_CONTAINER);
    // A failed init container ends the pod with the agent container still waiting: the setup's exit is the pod's.
    const setupEnd = setupCs?.state?.terminated;
    const setupFailed =
      phase === 'Failed' && !cs?.state?.terminated && setupEnd && setupEnd.exitCode !== 0 ? setupEnd : undefined;
    const terminated = cs?.state?.terminated ?? setupFailed;
    const lock = podLock(pod);
    const waiting = (lock ? lockedStepWaiting(pod) : undefined) ?? (setupCs?.state?.waiting ? setupCs : cs);
    return {
      name: pod.metadata.name,
      phase,
      pendingSince: phase === 'Pending' ? (pod.metadata.creationTimestamp ?? null) : null,
      // A waiting init container is the cause; the agent container behind it only reads "PodInitializing".
      reason: phase === 'Pending' ? waitingReason(pod, waiting) : (terminated?.reason ?? pod.status?.reason ?? null),
      exitCode: terminated ? terminated.exitCode : null,
      ...(setup ? { setup } : {}),
      ...(setupCs?.state?.running ? { setupRunning: true as const } : {}),
      ...(setupFailed ? { agentNeverRan: true as const } : {}),
      ...(lock ? { lock } : {}),
    };
  }

  async *streamLogs(podName: string, signal: AbortSignal, container: string = RUN_CONTAINER): AsyncIterable<string> {
    const sink = new PassThrough();
    const controller = await this.deps.log.log(this.ns, podName, container, sink as Writable, { follow: true });
    const stop = (): void => {
      controller.abort();
      sink.end();
    };
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    sink.on('error', () => sink.end());
    const lines = createInterface({ input: sink, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (signal.aborted) return;
        yield line;
      }
    } finally {
      signal.removeEventListener('abort', stop);
      lines.close();
      controller.abort();
    }
  }

  async exec(podName: string, command: string[], opts: { tty: boolean }): Promise<ExecSession> {
    const q = new URLSearchParams();
    for (const c of command) q.append('command', c);
    q.set('container', RUN_CONTAINER);
    q.set('stdin', 'true');
    q.set('stdout', 'true');
    q.set('stderr', 'true');
    q.set('tty', String(opts.tty));
    const path = `/api/v1/namespaces/${encodeURIComponent(this.ns)}/pods/${encodeURIComponent(podName)}/exec?${q}`;

    const dataCbs: ((d: Uint8Array) => void)[] = [];
    const closeCbs: ((code: number) => void)[] = [];
    let exitCode = 1;
    let closed = false;
    const socket = await this.deps.ws.connect(path, (stream, data) => {
      if (stream === STATUS) {
        exitCode = parseExitCode(data);
        return true;
      }
      if (stream === 1 || stream === 2) for (const cb of dataCbs) cb(new Uint8Array(data));
      return true;
    });
    socket.on('close', () => {
      if (closed) return;
      closed = true;
      for (const cb of closeCbs.splice(0)) cb(exitCode);
    });
    const frame = (channel: number, payload: Uint8Array): Buffer => Buffer.concat([Buffer.from([channel]), payload]);
    return {
      write: (data) => {
        if (!closed) socket.send(frame(STDIN, data));
      },
      resize: (cols, rows) => {
        if (!closed) socket.send(frame(RESIZE, Buffer.from(JSON.stringify({ Width: cols, Height: rows }))));
      },
      onData: (cb) => void dataCbs.push(cb),
      onClose: (cb) => {
        if (closed) queueMicrotask(() => cb(exitCode));
        else closeCbs.push(cb);
      },
      close: () => socket.close(),
    };
  }

  async deleteJob(jobName: string): Promise<void> {
    await this.deps.batch
      .deleteNamespacedJob({ name: jobName, namespace: this.ns, propagationPolicy: 'Foreground' })
      .then(() => undefined, ignore(404));
  }

  async listRunJobs(): Promise<RunJobRef[]> {
    const list = await this.deps.batch.listNamespacedJob({ namespace: this.ns, labelSelector: RUN_LABELS.runId });
    const out: RunJobRef[] = [];
    for (const job of list.items) {
      const ref = runRefFromLabels(job.metadata?.labels);
      const jobName = job.metadata?.name;
      if (jobName && ref) out.push({ jobName, ...ref });
    }
    return out;
  }

  async listSetupTestJobs(): Promise<SetupTestJobRef[]> {
    const list = await this.deps.batch.listNamespacedJob({
      namespace: this.ns,
      labelSelector: `${SETUP_TEST_LABELS.kind}=${SETUP_TEST_KIND}`,
    });
    const out: SetupTestJobRef[] = [];
    for (const job of list.items) {
      const ref = setupTestRefFromLabels(job.metadata?.labels);
      const jobName = job.metadata?.name;
      if (jobName && ref) out.push({ jobName, ...ref });
    }
    return out;
  }

  async listSetupTestSecrets(): Promise<SetupTestSecretRef[]> {
    const list = await this.deps.core.listNamespacedSecret({
      namespace: this.ns,
      labelSelector: `${SETUP_TEST_LABELS.kind}=${SETUP_TEST_KIND}`,
    });
    const out: SetupTestSecretRef[] = [];
    for (const secret of list.items) {
      const ref = setupTestRefFromLabels(secret.metadata?.labels);
      const secretName = secret.metadata?.name;
      if (secretName && ref) out.push({ secretName, ...ref });
    }
    return out;
  }

  async listRunSecrets(): Promise<RunSecretRef[]> {
    const list = await this.deps.core.listNamespacedSecret({ namespace: this.ns, labelSelector: RUN_LABELS.runId });
    const out: RunSecretRef[] = [];
    for (const secret of list.items) {
      const ref = runRefFromLabels(secret.metadata?.labels);
      const secretName = secret.metadata?.name;
      if (secretName && ref) out.push({ secretName, ...ref });
    }
    return out;
  }
}

/** Exit code from the exec status channel (a v1 Status): Success → 0, `ExitCode` cause → its value, "executable file … not found" (runc and crun/CRI-O wording) → 127, else 1. */
function parseExitCode(data: Buffer): number {
  let json: unknown;
  try {
    json = JSON.parse(data.toString('utf8'));
  } catch {
    return 1;
  }
  const parsed = ExecStatus.safeParse(json);
  if (!parsed.success) return 1;
  if (parsed.data.status === 'Success') return 0;
  const cause = parsed.data.details?.causes?.find((c) => c.reason === 'ExitCode');
  const n = Number.parseInt(cause?.message ?? '', 10);
  if (Number.isInteger(n)) return n;
  // The runtime refused to start the command (CRI/OCI text), so there is no ExitCode cause.
  if (/executable file\b.*\bnot found/i.test(parsed.data.message ?? '')) return EXEC_NOT_FOUND;
  return 1;
}

/** Builds the real gateway from a kubeconfig file / the default chain (`kubeconfig`) or the pod's service account. */
export function createRealKubeGateway(
  mode: 'kubeconfig' | 'incluster',
  namespace: string,
  kubeconfig?: string,
): RealKubeGateway {
  const kc = new KubeConfig();
  if (mode === 'incluster') kc.loadFromCluster();
  else if (kubeconfig) kc.loadFromFile(kubeconfig);
  else kc.loadFromDefault();
  // Own streams: the handler's defaults are process stdio, which a server-sent close frame would end.
  const handler = new WebSocketHandler(kc, undefined, {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  return new RealKubeGateway({
    batch: kc.makeApiClient(BatchV1Api),
    core: kc.makeApiClient(CoreV1Api),
    log: new FollowLog(kc),
    ws: {
      connect: async (path, onFrame) => {
        const ws = await handler.connect(path, null, onFrame);
        return {
          send: (d) => ws.send(d),
          close: () => ws.close(),
          on: (_event, cb) => ws.on('close', cb),
        };
      },
    },
    namespace,
  });
}
