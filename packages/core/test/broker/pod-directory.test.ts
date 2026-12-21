import type { CoreV1Api, V1Pod, Watch } from '@kubernetes/client-node';
import { describe, expect, it } from 'vitest';
import { checkSourcePod, createKubePodDirectory, skipPodDirectory } from '../../src/broker';
import { RUNS_NAMESPACE, SOURCE_POD_CASES, runPodLabels, type PodSpec } from './source-pod-cases';

const toPod = (p: PodSpec): V1Pod => ({
  metadata: { uid: p.uid, name: p.name, namespace: p.namespace ?? RUNS_NAMESPACE, labels: p.labels },
  status: { podIP: p.ip, phase: p.phase ?? 'Running' },
});

type Cb = (phase: string, obj: V1Pod) => void;

function fakes(initial: PodSpec[] = []) {
  const watchers: { cb: Cb; done: (e: unknown) => void; aborted: boolean }[] = [];
  const api = {
    listNamespacedPod: async (a: { namespace: string }) => {
      expect(a.namespace).toBe(RUNS_NAMESPACE);
      return { metadata: { resourceVersion: '7' }, items: initial.map(toPod) };
    },
  } as unknown as CoreV1Api;
  const watch = {
    watch: async (path: string, _q: unknown, cb: Cb, done: (e: unknown) => void) => {
      expect(path).toBe(`/api/v1/namespaces/${RUNS_NAMESPACE}/pods`);
      const w = { cb, done, aborted: false };
      watchers.push(w);
      return { abort: () => (w.aborted = true) } as unknown as AbortController;
    },
  } as unknown as Watch;
  return { api, watch, watchers };
}

describe('pod directory', () => {
  for (const c of SOURCE_POD_CASES) {
    it(`source pod: ${c.name}`, async () => {
      const f = fakes();
      const dir = c.skip
        ? skipPodDirectory()
        : await createKubePodDirectory({ api: f.api, watch: f.watch, runsNamespace: RUNS_NAMESPACE });
      for (const e of c.events) f.watchers[0]?.cb(e.phase, toPod(e.pod));
      expect(
        checkSourcePod(dir, c.ip, { runsNamespace: RUNS_NAMESPACE, expect: c.expect, skip: c.skip ?? false }),
      ).toBe(c.result);
      dir.close();
    });
  }

  it('knows pods that already ran at startup', async () => {
    const pod: PodSpec = { uid: 'u1', name: 'p', ip: '10.1.1.1', labels: runPodLabels('o', 'r') };
    const f = fakes([pod]);
    const dir = await createKubePodDirectory({ api: f.api, watch: f.watch, runsNamespace: RUNS_NAMESPACE });
    expect(dir.lookup('10.1.1.1')?.labels['agentdesk/run-id']).toBe('r');
    dir.close();
  });

  it('forgets a pod that finished', async () => {
    const pod: PodSpec = { uid: 'u1', name: 'p', ip: '10.1.1.1', labels: runPodLabels('o', 'r') };
    const f = fakes();
    const dir = await createKubePodDirectory({ api: f.api, watch: f.watch, runsNamespace: RUNS_NAMESPACE });
    f.watchers[0]?.cb('ADDED', toPod(pod));
    f.watchers[0]?.cb('MODIFIED', toPod({ ...pod, phase: 'Succeeded' }));
    expect(dir.lookup('10.1.1.1')).toBeNull();
    dir.close();
  });

  it('re-lists and watches again when the watch ends, and stops after close', async () => {
    const f = fakes();
    const dir = await createKubePodDirectory({ api: f.api, watch: f.watch, runsNamespace: RUNS_NAMESPACE });
    f.watchers[0]?.done(null);
    await new Promise((r) => setTimeout(r, 20));
    expect(f.watchers).toHaveLength(2);
    dir.close();
    expect(f.watchers[1]?.aborted).toBe(true);
    f.watchers[1]?.done(null);
    await new Promise((r) => setTimeout(r, 20));
    expect(f.watchers).toHaveLength(2);
  });
});
