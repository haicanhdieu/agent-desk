import type { CoreV1Api, V1Pod, Watch } from '@kubernetes/client-node';
import { describe, expect, it, vi } from 'vitest';
import {
  checkSourcePod,
  createKubePodDirectory,
  grantSecretName,
  podGrantName,
  skipPodDirectory,
} from '../../src/broker';
import { ORG_A, RUN_A, RUN_B, RUNS_NAMESPACE, SOURCE_POD_CASES, runPodLabels, type PodSpec } from './source-pod-cases';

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

  it('stops trusting its pods after a bounded time of failing to list, and trusts them again once a list works', async () => {
    const pod: PodSpec = { uid: 'u1', name: 'p', ip: '10.1.1.1', labels: runPodLabels('o', 'r') };
    let fail = false;
    const f = fakes([pod]);
    const api = {
      listNamespacedPod: (a: { namespace: string }) =>
        fail ? Promise.reject(new Error('api down')) : (f.api.listNamespacedPod as (a: unknown) => Promise<unknown>)(a),
    } as unknown as CoreV1Api;
    vi.useFakeTimers();
    try {
      const dir = await createKubePodDirectory({
        api,
        watch: f.watch,
        runsNamespace: RUNS_NAMESPACE,
        staleAfterMs: 50,
      });
      fail = true;
      f.watchers[0]?.done(null);
      await vi.advanceTimersByTimeAsync(10);
      expect(dir.lookup('10.1.1.1')).not.toBeNull();
      await vi.advanceTimersByTimeAsync(80);
      expect(dir.lookup('10.1.1.1')).toBeNull();
      fail = false;
      // The relist backoff doubles up to its cap; run past it.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(dir.lookup('10.1.1.1')?.labels['agentdesk/run-id']).toBe('r');
      dir.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('derives the grant name of a pod from its labels, and none without them', () => {
    const entry = (labels: Record<string, string>) => ({ ip: '10.0.0.1', namespace: RUNS_NAMESPACE, labels });
    expect(podGrantName(entry(runPodLabels(ORG_A, RUN_A)))).toBe(grantSecretName(ORG_A, 'run', RUN_A));
    expect(
      podGrantName(
        entry({ 'agentdesk/org-id': ORG_A, 'agentdesk/kind': 'setup-test', 'agentdesk/setup-test-id': RUN_A }),
      ),
    ).toBe(grantSecretName(ORG_A, 'setup-test', RUN_A));
    expect(podGrantName(entry({ 'agentdesk/run-id': RUN_A }))).toBeNull();
    expect(podGrantName(entry({ 'agentdesk/org-id': ORG_A }))).toBeNull();
    expect(podGrantName(entry({ 'agentdesk/org-id': 'not-a-uuid', 'agentdesk/run-id': RUN_A }))).toBeNull();
  });
});

describe('pod directory events', () => {
  const labels = runPodLabels(ORG_A, RUN_A);
  const pod = (over: Partial<PodSpec> = {}): PodSpec => ({ uid: 'u1', name: 'p', ip: '10.1.1.1', labels, ...over });

  it('ignores a pod without a uid and drops a pod that lost its IP or finished', async () => {
    const f = fakes();
    const dir = await createKubePodDirectory({ api: f.api, watch: f.watch, runsNamespace: RUNS_NAMESPACE });
    const cb = f.watchers[0]?.cb;
    cb?.('ADDED', toPod(pod({ uid: '' })));
    expect(dir.lookup('10.1.1.1')).toBeNull();
    cb?.('ADDED', toPod(pod()));
    expect(dir.lookup('10.1.1.1')).not.toBeNull();
    cb?.('MODIFIED', toPod(pod({ ip: undefined })));
    expect(dir.lookup('10.1.1.1')).toBeNull();
    cb?.('ADDED', toPod(pod()));
    cb?.('MODIFIED', toPod(pod({ phase: 'Succeeded' })));
    expect(dir.lookup('10.1.1.1')).toBeNull();
    dir.close();
  });

  it('moves a pod to its new IP and keeps an IP that another pod took over', async () => {
    const f = fakes();
    const dir = await createKubePodDirectory({ api: f.api, watch: f.watch, runsNamespace: RUNS_NAMESPACE });
    const cb = f.watchers[0]?.cb;
    cb?.('ADDED', toPod(pod()));
    cb?.('MODIFIED', toPod(pod({ ip: '10.1.1.2' })));
    expect(dir.lookup('10.1.1.1')).toBeNull();
    expect(dir.lookup('10.1.1.2')?.labels['agentdesk/run-id']).toBe(RUN_A);
    cb?.('ADDED', toPod(pod({ uid: 'u2', ip: '10.1.1.2', labels: runPodLabels(ORG_A, RUN_B) })));
    cb?.('DELETED', toPod(pod()));
    expect(dir.lookup('10.1.1.2')?.labels['agentdesk/run-id']).toBe(RUN_B);
    cb?.('DELETED', toPod(pod({ uid: '' })));
    cb?.('DELETED', toPod(pod({ uid: 'never-seen' })));
    cb?.('BOOKMARK', toPod(pod({ uid: 'u3', ip: '10.1.1.3' })));
    expect(dir.lookup('10.1.1.3')).toBeNull();
    dir.close();
  });

  it('records an empty namespace and no labels for a pod that has neither', async () => {
    const f = fakes();
    const dir = await createKubePodDirectory({ api: f.api, watch: f.watch, runsNamespace: RUNS_NAMESPACE });
    f.watchers[0]?.cb('ADDED', { metadata: { uid: 'u9' }, status: { podIP: '10.9.9.9' } });
    expect(dir.lookup('10.9.9.9')).toMatchObject({ namespace: '', labels: {} });
    dir.close();
  });

  it('ignores events and watch errors after close', async () => {
    const f = fakes();
    const dir = await createKubePodDirectory({ api: f.api, watch: f.watch, runsNamespace: RUNS_NAMESPACE });
    const w = f.watchers[0];
    dir.close();
    expect(w?.aborted).toBe(true);
    w?.cb('ADDED', toPod(pod()));
    expect(dir.lookup('10.1.1.1')).toBeNull();
    w?.done(new Error('late'));
    expect(f.watchers).toHaveLength(1);
  });

  it('lists from the start when the list has no resourceVersion', async () => {
    const queries: unknown[] = [];
    const api = {
      listNamespacedPod: async () => ({ items: [] }),
    } as unknown as CoreV1Api;
    const watch = {
      watch: async (_p: string, q: unknown) => {
        queries.push(q);
        return { abort: () => undefined } as unknown as AbortController;
      },
    } as unknown as Watch;
    const dir = await createKubePodDirectory({ api, watch, runsNamespace: RUNS_NAMESPACE });
    expect(queries[0]).toEqual({ allowWatchBookmarks: true });
    dir.close();
  });

  it('relists after a watch error, backs off when the relist fails, and stops after close', async () => {
    vi.useFakeTimers();
    try {
      let lists = 0;
      let fail = false;
      const api = {
        listNamespacedPod: async () => {
          lists += 1;
          if (fail) throw new Error('down');
          return { items: [] };
        },
      } as unknown as CoreV1Api;
      const ws: { done: (e: unknown) => void }[] = [];
      const watch = {
        watch: async (_p: string, _q: unknown, _cb: Cb, done: (e: unknown) => void) => {
          ws.push({ done });
          return { abort: () => undefined } as unknown as AbortController;
        },
      } as unknown as Watch;
      const dir = await createKubePodDirectory({ api, watch, runsNamespace: RUNS_NAMESPACE });
      fail = true;
      ws[0]?.done(new Error('watch ended'));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lists).toBeGreaterThan(2);
      const seen = lists;
      dir.close();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(lists).toBeLessThanOrEqual(seen + 1);
      fail = false;
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers no grant name for a setup-test pod without its id and one with it', () => {
    const setup = {
      uid: 'u',
      ip: '1.1.1.1',
      namespace: RUNS_NAMESPACE,
      labels: { 'agentdesk/org-id': ORG_A, 'agentdesk/kind': 'setup-test' },
    };
    expect(podGrantName(setup)).toBeNull();
    expect(podGrantName({ ...setup, labels: { ...setup.labels, 'agentdesk/setup-test-id': RUN_A } })).toBe(
      grantSecretName(ORG_A, 'setup-test', RUN_A),
    );
  });
});
