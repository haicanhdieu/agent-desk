import { mkdir, mkdtemp, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CoreV1Api } from '@kubernetes/client-node';
import { describe, expect, it } from 'vitest';
import {
  FileGrantBackend,
  GRANT_CACHE_MAX,
  GrantReader,
  GrantWriter,
  KubeGrantBackend,
  MemoryGrantBackend,
  createGrantBackend,
  grantSecretName,
  type Grant,
  type GrantBackend,
} from '../../src/broker';

const ORG = '11111111-1111-4111-8111-111111111111';
const RUN = '22222222-2222-4222-8222-222222222222';
const TEST = '33333333-3333-4333-8333-333333333333';

function grant(subject: 'run' | 'setup-test' = 'run', value = 'v1'): Grant {
  return {
    version: 1,
    orgId: ORG,
    projectId: '44444444-4444-4444-8444-444444444444',
    subject,
    subjectId: subject === 'run' ? RUN : TEST,
    routes: [],
    values: { 'code:token': value },
    placeholders: { 'code:token': 'agentdesk-placeholder-abc' },
    proxyKeySha256: 'a'.repeat(64),
    ca: { certPem: 'cert', keyPem: 'key' },
    createdAt: '2026-12-20T10:00:00.000Z',
  };
}

function testClock(): { now(): Date; advance(ms: number): void } {
  let t = Date.parse('2026-12-20T10:00:00.000Z');
  return { now: () => new Date(t), advance: (ms) => (t += ms) };
}

function countingBackend(inner: GrantBackend): GrantBackend & { gets: number } {
  const c = {
    gets: 0,
    namespace: inner.namespace,
    put: (...a: Parameters<GrantBackend['put']>) => inner.put(...a),
    get: (name: string) => {
      c.gets += 1;
      return inner.get(name);
    },
    delete: (name: string) => inner.delete(name),
    list: () => inner.list(),
  };
  return c;
}

describe('broker grant store', () => {
  it('reads back what was written', async () => {
    const backend = new MemoryGrantBackend();
    await new GrantWriter(backend).write(grant());
    const reader = new GrantReader(backend, { ttlMs: 10_000, clock: testClock() });
    expect(await reader.read(grantSecretName(ORG, 'run', RUN))).toEqual(grant());
  });

  it('keeps one object with the same name when a grant is replaced', async () => {
    const backend = new MemoryGrantBackend();
    const writer = new GrantWriter(backend);
    await writer.write(grant('run', 'v1'));
    await writer.write(grant('run', 'v2'));
    expect(await writer.list()).toHaveLength(1);
    const reader = new GrantReader(backend, { ttlMs: 0, clock: testClock() });
    expect((await reader.read(grantSecretName(ORG, 'run', RUN)))?.values['code:token']).toBe('v2');
  });

  it('readFresh sees a removed grant inside the TTL and refreshes the cache', async () => {
    const backend = new MemoryGrantBackend();
    const writer = new GrantWriter(backend);
    await writer.write(grant());
    const reader = new GrantReader(backend, { ttlMs: 10_000, clock: testClock() });
    const name = grantSecretName(ORG, 'run', RUN);
    expect(await reader.read(name)).not.toBeNull();
    await writer.remove(ORG, 'run', RUN);
    expect(await reader.read(name)).not.toBeNull();
    expect(await reader.readFresh(name)).toBeNull();
    expect(await reader.read(name)).toBeNull();
  });

  it('returns null after remove once the TTL has passed', async () => {
    const backend = new MemoryGrantBackend();
    const clock = testClock();
    const writer = new GrantWriter(backend);
    const reader = new GrantReader(backend, { ttlMs: 10_000, clock });
    const name = grantSecretName(ORG, 'run', RUN);
    await writer.write(grant());
    expect(await reader.read(name)).not.toBeNull();
    await writer.remove(ORG, 'run', RUN);
    expect(await reader.read(name)).not.toBeNull();
    clock.advance(10_001);
    expect(await reader.read(name)).toBeNull();
  });

  it('serves a read inside the TTL from cache and re-reads after it', async () => {
    const memory = new MemoryGrantBackend();
    const backend = countingBackend(memory);
    const clock = testClock();
    const writer = new GrantWriter(backend);
    const reader = new GrantReader(backend, { ttlMs: 10_000, clock });
    const name = grantSecretName(ORG, 'run', RUN);
    await writer.write(grant('run', 'v1'));
    await reader.read(name);
    await writer.write(grant('run', 'v2'));
    clock.advance(9_999);
    expect((await reader.read(name))?.values['code:token']).toBe('v1');
    expect(backend.gets).toBe(1);
    clock.advance(2);
    expect((await reader.read(name))?.values['code:token']).toBe('v2');
    expect(backend.gets).toBe(2);
  });

  it('drops an expired entry when it is read, even when the re-read fails', async () => {
    const memory = new MemoryGrantBackend();
    const clock = testClock();
    let fail = false;
    const backend: GrantBackend = {
      namespace: memory.namespace,
      put: (...a: Parameters<GrantBackend['put']>) => memory.put(...a),
      get: (name: string) => (fail ? Promise.reject(new Error('backend down')) : memory.get(name)),
      delete: (name: string) => memory.delete(name),
      list: () => memory.list(),
    };
    await new GrantWriter(backend).write(grant());
    const reader = new GrantReader(backend, { ttlMs: 10_000, clock });
    await reader.read(grantSecretName(ORG, 'run', RUN));
    expect(reader.size).toBe(1);
    clock.advance(10_001);
    fail = true;
    await expect(reader.read(grantSecretName(ORG, 'run', RUN))).rejects.toThrow('backend down');
    expect(reader.size).toBe(0);
  });

  it('keeps the cache within its cap when a pod asks for many distinct names', async () => {
    const reader = new GrantReader(new MemoryGrantBackend(), { ttlMs: 10_000, clock: testClock() });
    for (let i = 0; i < GRANT_CACHE_MAX + 5; i += 1) await reader.read(`agentdesk-grant-missing-${i}`);
    expect(reader.size).toBeLessThanOrEqual(GRANT_CACHE_MAX);
    expect(reader.size).toBeGreaterThan(0);
  });

  it('drops the oldest entry at the cap and keeps a real grant a flood of made-up names does not reach', async () => {
    const memory = new MemoryGrantBackend();
    const backend = countingBackend(memory);
    await new GrantWriter(backend).write(grant());
    const reader = new GrantReader(backend, { ttlMs: 10_000, clock: testClock() });
    for (let i = 0; i < GRANT_CACHE_MAX - 1; i += 1) await reader.read(`agentdesk-grant-missing-${i}`);
    const real = grantSecretName(ORG, 'run', RUN);
    await reader.read(real);
    await reader.read('agentdesk-grant-missing-extra');
    expect(reader.size).toBe(GRANT_CACHE_MAX);
    const before = backend.gets;
    // The oldest made-up name went; the real grant is still cached.
    expect(await reader.read(real)).not.toBeNull();
    expect(backend.gets).toBe(before);
    await reader.read('agentdesk-grant-missing-0');
    expect(backend.gets).toBe(before + 1);
  });

  it('merges concurrent reads of one name into one backend read', async () => {
    const memory = new MemoryGrantBackend();
    const backend = countingBackend(memory);
    await new GrantWriter(backend).write(grant());
    const reader = new GrantReader(backend, { ttlMs: 0, clock: testClock() });
    const name = grantSecretName(ORG, 'run', RUN);
    const all = await Promise.all([reader.read(name), reader.read(name), reader.read(name)]);
    expect(all.every((g) => g !== null)).toBe(true);
    expect(backend.gets).toBe(1);
    await reader.read(name);
    expect(backend.gets).toBe(2);
  });

  it('does not echo a value when a stored grant is damaged', async () => {
    const backend = new MemoryGrantBackend();
    await backend.put('org-x-grant-y', { grant: '{"secret-value-123":', digest: 'zz' }, {});
    const reader = new GrantReader(backend, { ttlMs: 1, clock: testClock() });
    const err = await reader.read('org-x-grant-y').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String((err as Error).message)).not.toContain('secret-value-123');
  });

  it('lists org, subject and id from labels and skips a Secret without them', async () => {
    const backend = new MemoryGrantBackend();
    const writer = new GrantWriter(backend);
    await writer.write(grant('run'));
    await writer.write(grant('setup-test'));
    await backend.put('stray', {}, { 'agentdesk/kind': 'grant' });
    const listed = await writer.list();
    expect(listed).toHaveLength(2);
    expect(listed).toContainEqual({
      orgId: ORG,
      subject: 'run',
      subjectId: RUN,
      name: grantSecretName(ORG, 'run', RUN),
    });
    expect(listed).toContainEqual({
      orgId: ORG,
      subject: 'setup-test',
      subjectId: TEST,
      name: grantSecretName(ORG, 'setup-test', TEST),
    });
  });

  it('records the broker namespace on the memory backend', () => {
    expect(new MemoryGrantBackend('agentdesk-broker').namespace).toBe('agentdesk-broker');
    const b = createGrantBackend({
      KUBE_MODE: 'fake',
      KUBECONFIG: undefined,
      FAKE_STATE_DIR: '/nonexistent',
      BROKER_NAMESPACE: 'broker-ns',
    });
    expect(b.namespace).toBe('broker-ns');
  });

  it('stores grants in files with mode 0600 under FAKE_STATE_DIR/grants', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'grants-'));
    const backend = createGrantBackend({
      KUBE_MODE: 'fake',
      KUBECONFIG: undefined,
      FAKE_STATE_DIR: dir,
      BROKER_NAMESPACE: 'broker-ns',
    });
    const writer = new GrantWriter(backend);
    await writer.write(grant());
    const name = grantSecretName(ORG, 'run', RUN);
    const files = await readdir(join(dir, 'grants'));
    expect(files).toEqual([`${name}.json`]);
    expect((await stat(join(dir, 'grants', files[0] ?? ''))).mode & 0o777).toBe(0o600);
    expect(await writer.list()).toHaveLength(1);
    expect(await new GrantReader(backend, { ttlMs: 0, clock: testClock() }).read(name)).toEqual(grant());
    await writer.remove(ORG, 'run', RUN);
    await writer.remove(ORG, 'run', RUN);
    expect(await writer.list()).toEqual([]);
  });

  it('keeps the file backend from escaping its directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'grants-'));
    await expect(new FileGrantBackend(dir, 'agentdesk').get('../etc')).rejects.toThrow('invalid secret name');
  });
});

describe('kubernetes grant backend', () => {
  function fakeApi() {
    const calls: { op: string; namespace?: string; name?: string; labelSelector?: string }[] = [];
    const store = new Map<string, { data: Record<string, string>; labels: Record<string, string> }>();
    const notFound = Object.assign(new Error('nf'), { code: 404 });
    const api = {
      createNamespacedSecret: async (a: {
        namespace: string;
        body: { metadata: { name: string; labels: Record<string, string> }; stringData: Record<string, string> };
      }) => {
        calls.push({ op: 'create', namespace: a.namespace, name: a.body.metadata.name });
        if (store.has(a.body.metadata.name)) throw Object.assign(new Error('exists'), { code: 409 });
        store.set(a.body.metadata.name, { data: a.body.stringData, labels: a.body.metadata.labels });
      },
      replaceNamespacedSecret: async (a: {
        name: string;
        namespace: string;
        body: { metadata: { labels: Record<string, string> }; stringData: Record<string, string> };
      }) => {
        calls.push({ op: 'replace', namespace: a.namespace, name: a.name });
        store.set(a.name, { data: a.body.stringData, labels: a.body.metadata.labels });
      },
      readNamespacedSecret: async (a: { name: string; namespace: string }) => {
        calls.push({ op: 'read', namespace: a.namespace, name: a.name });
        const s = store.get(a.name);
        if (!s) throw notFound;
        return {
          data: Object.fromEntries(Object.entries(s.data).map(([k, v]) => [k, Buffer.from(v).toString('base64')])),
        };
      },
      deleteNamespacedSecret: async (a: { name: string; namespace: string }) => {
        calls.push({ op: 'delete', namespace: a.namespace, name: a.name });
        if (!store.delete(a.name)) throw notFound;
      },
      listNamespacedSecret: async (a: { namespace: string; labelSelector?: string }) => {
        calls.push({ op: 'list', namespace: a.namespace, labelSelector: a.labelSelector });
        return { items: [...store].map(([name, s]) => ({ metadata: { name, labels: s.labels } })) };
      },
    };
    return { api: api as unknown as CoreV1Api, calls };
  }

  it('targets BROKER_NAMESPACE for every call and labels the Secret', async () => {
    const { api, calls } = fakeApi();
    const backend = new KubeGrantBackend(api, 'broker-ns');
    const writer = new GrantWriter(backend);
    await writer.write(grant());
    await writer.write(grant('run', 'v2'));
    const name = grantSecretName(ORG, 'run', RUN);
    expect((await new GrantReader(backend, { ttlMs: 0, clock: testClock() }).read(name))?.values['code:token']).toBe(
      'v2',
    );
    expect(await writer.list()).toHaveLength(1);
    await writer.remove(ORG, 'run', RUN);
    await writer.remove(ORG, 'run', RUN);
    expect(calls.map((c) => c.op)).toEqual(['create', 'create', 'replace', 'read', 'list', 'delete', 'delete']);
    expect(calls.every((c) => c.namespace === 'broker-ns')).toBe(true);
    expect(calls.find((c) => c.op === 'list')?.labelSelector).toBe('agentdesk/kind=grant');
  });

  it('writes the kind, org and run labels, and setup-test id for a setup test', async () => {
    const labels: Record<string, string>[] = [];
    const backend = new MemoryGrantBackend();
    const orig = backend.put.bind(backend);
    backend.put = (n, d, l) => {
      labels.push(l);
      return orig(n, d, l);
    };
    const writer = new GrantWriter(backend);
    await writer.write(grant('run'));
    await writer.write(grant('setup-test'));
    expect(labels[0]).toMatchObject({ 'agentdesk/kind': 'grant', 'agentdesk/org-id': ORG, 'agentdesk/run-id': RUN });
    expect(labels[1]).toMatchObject({
      'agentdesk/kind': 'grant',
      'agentdesk/org-id': ORG,
      'agentdesk/setup-test-id': TEST,
    });
  });
});

describe('kubernetes grant backend errors', () => {
  const NAME = grantSecretName(ORG, 'run', RUN);
  function failing(err: unknown, over: Record<string, unknown> = {}) {
    const boom = async () => {
      throw err;
    };
    return new KubeGrantBackend(
      {
        createNamespacedSecret: boom,
        replaceNamespacedSecret: boom,
        readNamespacedSecret: boom,
        deleteNamespacedSecret: boom,
        listNamespacedSecret: boom,
        ...over,
      } as unknown as CoreV1Api,
      'ns',
    );
  }

  it('rethrows a create error that is not a conflict, whatever its shape', async () => {
    await expect(failing(Object.assign(new Error('forbidden'), { code: 403 })).put(NAME, {}, {})).rejects.toThrow(
      'forbidden',
    );
    await expect(failing('plain string').put(NAME, {}, {})).rejects.toBe('plain string');
    await expect(failing(null).put(NAME, {}, {})).rejects.toBeNull();
    await expect(failing(new Error('no status')).put(NAME, {}, {})).rejects.toThrow('no status');
  });

  it('treats a statusCode of 409 as a conflict and replaces', async () => {
    let replaced = false;
    const backend = failing(Object.assign(new Error('exists'), { statusCode: 409 }), {
      replaceNamespacedSecret: async () => {
        replaced = true;
      },
    });
    await backend.put(NAME, { a: 'b' }, {});
    expect(replaced).toBe(true);
  });

  it('answers null for a missing Secret by statusCode and rethrows other read errors', async () => {
    expect(await failing(Object.assign(new Error('nf'), { statusCode: 404 })).get(NAME)).toBeNull();
    await expect(failing(Object.assign(new Error('down'), { code: 500 })).get(NAME)).rejects.toThrow('down');
  });

  it('reads a Secret without data as an empty map', async () => {
    const backend = failing(null, { readNamespacedSecret: async () => ({}) });
    expect(await backend.get(NAME)).toEqual({});
  });

  it('rethrows a delete error that is not a 404', async () => {
    await expect(failing(Object.assign(new Error('down'), { code: 500 })).delete(NAME)).rejects.toThrow('down');
    await expect(failing(Object.assign(new Error('nf'), { code: 404 })).delete(NAME)).resolves.toBeUndefined();
  });

  it('passes the limit to the list call and skips an item without a name', async () => {
    const seen: unknown[] = [];
    const backend = failing(null, {
      listNamespacedSecret: async (a: unknown) => {
        seen.push(a);
        return { items: [{ metadata: {} }, {}, { metadata: { name: 'x' } }] };
      },
    });
    expect(await backend.list({ limit: 5 })).toEqual([{ name: 'x', labels: {} }]);
    expect(seen[0]).toMatchObject({ limit: 5 });
    await backend.list();
    expect(seen[1]).not.toHaveProperty('limit');
  });
});

describe('file grant backend errors', () => {
  it('rejects a corrupt or malformed grant file without echoing its content', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'grants-'));
    const backend = new FileGrantBackend(dir, 'ns');
    const name = grantSecretName(ORG, 'run', RUN);
    await writeFile(join(dir, `${name}.json`), '{"secret-value":');
    await expect(backend.get(name)).rejects.toThrow(/^corrupt grant file$/);
    await writeFile(join(dir, `${name}.json`), JSON.stringify({ labels: {}, data: {}, extra: 'secret-value' }));
    await expect(backend.get(name)).rejects.toThrow(/^corrupt grant file$/);
  });

  it('rethrows a read error that is not a missing file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'grants-'));
    const name = grantSecretName(ORG, 'run', RUN);
    await mkdir(join(dir, `${name}.json`));
    await expect(new FileGrantBackend(dir, 'ns').get(name)).rejects.toThrow(/EISDIR/);
  });

  it('lists nothing when the directory does not exist and rethrows other list errors', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'grants-'));
    expect(await new FileGrantBackend(join(dir, 'missing'), 'ns').list()).toEqual([]);
    const file = join(dir, 'afile');
    await writeFile(file, 'x');
    await expect(new FileGrantBackend(file, 'ns').list()).rejects.toThrow(/ENOTDIR/);
  });

  it('lists only grant files, skipping dotfiles and other extensions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'grants-'));
    const backend = new FileGrantBackend(dir, 'ns');
    const name = grantSecretName(ORG, 'run', RUN);
    await backend.put(name, { a: 'b' }, { 'agentdesk/org-id': ORG });
    await writeFile(join(dir, '.hidden.json'), '{}');
    await writeFile(join(dir, 'notes.txt'), 'x');
    expect(await backend.list()).toEqual([{ name, labels: { 'agentdesk/org-id': ORG } }]);
  });

  it('removes its temp file and rethrows when the final rename fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'grants-'));
    const name = grantSecretName(ORG, 'run', RUN);
    // A non-empty directory at the target makes rename fail.
    await mkdir(join(dir, `${name}.json`));
    await writeFile(join(dir, `${name}.json`, 'keep'), 'x');
    await expect(new FileGrantBackend(dir, 'ns').put(name, { a: 'b' }, {})).rejects.toThrow();
    expect((await readdir(dir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});

describe('createGrantBackend for a cluster', () => {
  it('builds a kube backend from a kubeconfig file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kc-'));
    const file = join(dir, 'config');
    await writeFile(
      file,
      [
        'apiVersion: v1',
        'kind: Config',
        'current-context: c',
        'clusters: [{name: c, cluster: {server: "https://127.0.0.1:1"}}]',
        'contexts: [{name: c, context: {cluster: c, user: u}}]',
        'users: [{name: u, user: {token: t}}]',
      ].join('\n'),
    );
    const b = createGrantBackend({
      KUBE_MODE: 'kubeconfig',
      KUBECONFIG: file,
      FAKE_STATE_DIR: dir,
      BROKER_NAMESPACE: 'broker-ns',
    });
    expect(b).toBeInstanceOf(KubeGrantBackend);
    expect(b.namespace).toBe('broker-ns');
  });

  it('builds a kube backend from the default kubeconfig when none is named', () => {
    const b = createGrantBackend({
      KUBE_MODE: 'kubeconfig',
      KUBECONFIG: undefined,
      FAKE_STATE_DIR: '/nonexistent',
      BROKER_NAMESPACE: 'broker-ns',
    });
    expect(b).toBeInstanceOf(KubeGrantBackend);
  });

  it('builds a kube backend in in-cluster mode', () => {
    const prev = { h: process.env.KUBERNETES_SERVICE_HOST, p: process.env.KUBERNETES_SERVICE_PORT };
    delete process.env.KUBERNETES_SERVICE_HOST;
    delete process.env.KUBERNETES_SERVICE_PORT;
    try {
      const make = () =>
        createGrantBackend({
          KUBE_MODE: 'incluster',
          KUBECONFIG: undefined,
          FAKE_STATE_DIR: '/nonexistent',
          BROKER_NAMESPACE: 'broker-ns',
        });
      expect(make()).toBeInstanceOf(KubeGrantBackend);
    } finally {
      if (prev.h !== undefined) process.env.KUBERNETES_SERVICE_HOST = prev.h;
      if (prev.p !== undefined) process.env.KUBERNETES_SERVICE_PORT = prev.p;
    }
  });
});

describe('grant writer listing', () => {
  it('skips an entry without an org label or without a run or setup-test id', async () => {
    const backend = new MemoryGrantBackend();
    await backend.put('a', {}, { 'agentdesk/run-id': RUN });
    await backend.put('b', {}, { 'agentdesk/org-id': ORG });
    await backend.put('c', {}, { 'agentdesk/org-id': ORG, 'agentdesk/setup-test-id': TEST });
    expect(await new GrantWriter(backend).list()).toEqual([
      { orgId: ORG, subject: 'setup-test', subjectId: TEST, name: 'c' },
    ]);
  });

  it('readFresh bypasses a cached entry', async () => {
    const backend = new MemoryGrantBackend();
    await new GrantWriter(backend).write(grant());
    const reader = new GrantReader(backend, { ttlMs: 60_000, clock: testClock() });
    const name = grantSecretName(ORG, 'run', RUN);
    await reader.read(name);
    await backend.delete(name);
    expect(await reader.read(name)).not.toBeNull();
    expect(await reader.readFresh(name)).toBeNull();
  });
});
