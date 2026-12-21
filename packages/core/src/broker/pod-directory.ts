import type { CoreV1Api, V1Pod, Watch } from '@kubernetes/client-node';
import { RUN_LABELS, SETUP_TEST_KIND, SETUP_TEST_LABELS } from '../kube/gateway';
import type { GrantSubject } from './grant';

export interface PodEntry {
  ip: string;
  namespace: string;
  labels: Record<string, string>;
}

export interface PodDirectory {
  lookup(ip: string): PodEntry | null;
  close(): void;
}

const RELIST_DELAY_MS = 5;
const RELIST_MAX_DELAY_MS = 5000;

interface Stored extends PodEntry {
  uid: string;
}

/**
 * Pod IP to pod, from a list and a watch of the pods in `runsNamespace`. A deleted or finished pod leaves at once; an
 * IP reused by a new pod maps to the new pod only (a late delete of the old pod does not remove it). When the watch
 * ends the directory lists again and re-watches until `close()`.
 */
export async function createKubePodDirectory(o: {
  api: CoreV1Api;
  watch: Watch;
  runsNamespace: string;
}): Promise<PodDirectory> {
  const byIp = new Map<string, Stored>();
  const ipOfUid = new Map<string, string>();
  let closed = false;
  let abort: AbortController | null = null;

  const remove = (uid: string): void => {
    const ip = ipOfUid.get(uid);
    if (ip === undefined) return;
    ipOfUid.delete(uid);
    if (byIp.get(ip)?.uid === uid) byIp.delete(ip);
  };

  const upsert = (pod: V1Pod): void => {
    const uid = pod.metadata?.uid;
    if (!uid) return;
    const ip = pod.status?.podIP;
    const phase = pod.status?.phase;
    if (!ip || phase === 'Succeeded' || phase === 'Failed') {
      remove(uid);
      return;
    }
    const prev = ipOfUid.get(uid);
    if (prev !== undefined && prev !== ip) remove(uid);
    ipOfUid.set(uid, ip);
    byIp.set(ip, { uid, ip, namespace: pod.metadata?.namespace ?? '', labels: { ...pod.metadata?.labels } });
  };

  const onEvent = (phase: string, pod: V1Pod): void => {
    if (closed) return;
    if (phase === 'DELETED') {
      const uid = pod.metadata?.uid;
      if (uid) remove(uid);
    } else if (phase === 'ADDED' || phase === 'MODIFIED') upsert(pod);
  };

  const start = async (): Promise<void> => {
    const list = await o.api.listNamespacedPod({ namespace: o.runsNamespace });
    byIp.clear();
    ipOfUid.clear();
    for (const pod of list.items) upsert(pod);
    if (closed) return;
    const resourceVersion = list.metadata?.resourceVersion;
    abort = await o.watch.watch(
      `/api/v1/namespaces/${o.runsNamespace}/pods`,
      { ...(resourceVersion ? { resourceVersion } : {}), allowWatchBookmarks: true },
      onEvent,
      () => {
        if (!closed) void relist(RELIST_DELAY_MS);
      },
    );
    if (closed) abort.abort();
  };

  const relist = async (delay: number): Promise<void> => {
    await new Promise((r) => setTimeout(r, delay));
    if (closed) return;
    try {
      await start();
    } catch {
      if (!closed) void relist(Math.min(delay * 2, RELIST_MAX_DELAY_MS));
    }
  };

  await start();

  return {
    lookup: (ip) => byIp.get(ip) ?? null,
    close: () => {
      closed = true;
      abort?.abort();
    },
  };
}

/** Fake mode: no cluster, no pods; pair with `checkSourcePod(..., { skip: true })`. */
export function skipPodDirectory(): PodDirectory {
  return { lookup: () => null, close: () => undefined };
}

/**
 * Is `ip` a live sandbox pod in `runsNamespace` and, when `expect` is given, the pod of that run or setup test of that
 * org? `skip` (fake mode) accepts everything.
 */
export function checkSourcePod(
  dir: PodDirectory,
  ip: string,
  o: {
    runsNamespace: string;
    expect: { orgId: string; subject: GrantSubject; subjectId: string } | null;
    skip: boolean;
  },
): 'ok' | 'not_run_pod' | 'wrong_pod' {
  if (o.skip) return 'ok';
  const pod = dir.lookup(ip);
  if (!pod || pod.namespace !== o.runsNamespace) return 'not_run_pod';
  if (pod.labels['app.kubernetes.io/managed-by'] !== 'agentdesk') return 'not_run_pod';
  if (!o.expect) return 'ok';
  const l = pod.labels;
  if (l[RUN_LABELS.orgId] !== o.expect.orgId) return 'wrong_pod';
  if (o.expect.subject === 'run') {
    return l[RUN_LABELS.runId] === o.expect.subjectId && l[SETUP_TEST_LABELS.kind] !== SETUP_TEST_KIND
      ? 'ok'
      : 'wrong_pod';
  }
  return l[SETUP_TEST_LABELS.kind] === SETUP_TEST_KIND && l[SETUP_TEST_LABELS.setupTestId] === o.expect.subjectId
    ? 'ok'
    : 'wrong_pod';
}
