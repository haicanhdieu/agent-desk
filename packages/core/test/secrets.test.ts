import { mkdir, mkdtemp, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  FileSecretStore,
  KubeSecretStore,
  MemorySecretStore,
  credentialSecretName,
  projectEnvSecretName,
  assertSecretName,
  createSecretStore,
  parseConfig,
  type SecretsApi,
} from '../src';

describe('credentialSecretName', () => {
  it('joins org and agent ids', () => {
    expect(credentialSecretName('o1', 'a1')).toBe('org-o1-agent-a1');
  });
});

describe('projectEnvSecretName', () => {
  it('is org-<org>-env-<id>, a valid secret name, apart from the credential names', () => {
    const name = projectEnvSecretName('o1', 'e1');
    expect(name).toBe('org-o1-env-e1');
    expect(() => assertSecretName(name)).not.toThrow();
    expect(name).not.toBe(credentialSecretName('o1', 'e1'));
    expect(name).not.toContain('-agent-');
  });
});

describe.each([
  ['memory', async () => new MemorySecretStore()],
  ['file', async () => new FileSecretStore(join(await mkdtemp(join(tmpdir(), 'sec-')), 'secrets'))],
])('%s store', (_n, make) => {
  it('put/get/delete round-trips and overwrites', async () => {
    const s = await make();
    expect(await s.get('a-1')).toBeNull();
    await s.put('a-1', { type: 'api_key', value: 'v1' });
    await s.put('a-1', { type: 'api_key', value: 'v2' });
    expect(await s.get('a-1')).toEqual({ type: 'api_key', value: 'v2' });
    await s.delete('a-1');
    await s.delete('a-1');
    expect(await s.get('a-1')).toBeNull();
  });

  it.each(['../evil', 'a/b', 'A', '', 'a.b', 'x'.repeat(254)])('rejects unsafe name %j', async (name) => {
    const s = await make();
    await expect(s.put(name, { value: 'x' })).rejects.toThrow('invalid secret name');
    await expect(s.get(name)).rejects.toThrow('invalid secret name');
    await expect(s.delete(name)).rejects.toThrow('invalid secret name');
  });
});

describe.each([
  ['memory', async () => new MemorySecretStore()],
  ['file', async () => new FileSecretStore(join(await mkdtemp(join(tmpdir(), 'sec-')), 'secrets'))],
])('%s store, project env entry', (_n, make) => {
  it('put, replace, get and delete a { value } secret', async () => {
    const s = await make();
    const name = projectEnvSecretName('o1', 'e1');
    await s.put(name, { value: 'one' });
    expect(await s.get(name)).toEqual({ value: 'one' });
    await s.put(name, { value: 'two' });
    expect(await s.get(name)).toEqual({ value: 'two' });
    await s.delete(name);
    expect(await s.get(name)).toBeNull();
  });
});

describe('FileSecretStore permissions', () => {
  it('uses mode 0600 files in a 0700 directory and leaves no temp files', async () => {
    const dir = join(await mkdtemp(join(tmpdir(), 'sec-')), 'secrets');
    const s = new FileSecretStore(dir);
    await s.put('a-1', { value: 'x' });
    await s.put('a-1', { value: 'y' });
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, 'a-1.json'))).mode & 0o777).toBe(0o600);
    expect(await readdir(dir)).toEqual(['a-1.json']);
  });
});

describe('FileSecretStore corrupt files', () => {
  const VALUE = 'plain-credential-value-1234567890';
  it.each([
    ['truncated JSON', `{"type":"api_key","value":"${VALUE}`],
    ['wrong shape', JSON.stringify({ type: 'api_key', value: { nested: VALUE } })],
    ['not JSON', `value=${VALUE}`],
  ])('%s → a fixed error that quotes no content', async (_n, content) => {
    const dir = join(await mkdtemp(join(tmpdir(), 'sec-')), 'secrets');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'a-1.json'), content);
    const err = await new FileSecretStore(dir).get('a-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('corrupt secret file');
    expect((err as Error).cause).toBeUndefined();
    expect(JSON.stringify(err)).not.toContain('plain-credential');
    expect(String((err as Error).stack)).not.toContain('plain-credential');
  });
});

function mockApi() {
  return {
    createNamespacedSecret: vi.fn(),
    replaceNamespacedSecret: vi.fn(),
    readNamespacedSecret: vi.fn(),
    deleteNamespacedSecret: vi.fn(),
  } satisfies Record<keyof SecretsApi, unknown>;
}
const asApi = (m: ReturnType<typeof mockApi>) => m as unknown as SecretsApi;
const apiError = (code: number) => Object.assign(new Error('api'), { code });

describe('KubeSecretStore', () => {
  it('puts, replaces, gets and deletes a project env { value } secret', async () => {
    const api = mockApi();
    const s = new KubeSecretStore(asApi(api), 'ns');
    const name = projectEnvSecretName('o1', 'e1');
    await s.put(name, { value: 'one' });
    expect(api.createNamespacedSecret).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.objectContaining({ stringData: { value: 'one' } }) }),
    );
    api.createNamespacedSecret.mockRejectedValueOnce(apiError(409));
    await s.put(name, { value: 'two' });
    expect(api.replaceNamespacedSecret).toHaveBeenCalledWith(
      expect.objectContaining({ name, body: expect.objectContaining({ stringData: { value: 'two' } }) }),
    );
    api.readNamespacedSecret.mockResolvedValueOnce({ data: { value: Buffer.from('two').toString('base64') } });
    expect(await s.get(name)).toEqual({ value: 'two' });
    await s.delete(name);
    expect(api.deleteNamespacedSecret).toHaveBeenCalledWith({ name, namespace: 'ns' });
  });

  it('creates a labelled Opaque secret in the namespace', async () => {
    const api = mockApi();
    await new KubeSecretStore(asApi(api), 'agentdesk').put('org-1-agent-2', { type: 'api_key', value: 'v' });
    expect(api.createNamespacedSecret).toHaveBeenCalledWith({
      namespace: 'agentdesk',
      body: {
        metadata: {
          name: 'org-1-agent-2',
          namespace: 'agentdesk',
          labels: { 'app.kubernetes.io/managed-by': 'agentdesk', 'agentdesk/kind': 'credential' },
        },
        type: 'Opaque',
        stringData: { type: 'api_key', value: 'v' },
      },
    });
    expect(api.replaceNamespacedSecret).not.toHaveBeenCalled();
  });

  it('replaces when the secret already exists', async () => {
    const api = mockApi();
    api.createNamespacedSecret.mockRejectedValue(apiError(409));
    await new KubeSecretStore(asApi(api), 'ns').put('s-1', { value: 'v' });
    expect(api.replaceNamespacedSecret).toHaveBeenCalledWith(expect.objectContaining({ name: 's-1', namespace: 'ns' }));
  });

  it('propagates other create errors', async () => {
    const api = mockApi();
    api.createNamespacedSecret.mockRejectedValue(apiError(403));
    await expect(new KubeSecretStore(asApi(api), 'ns').put('s-1', { value: 'v' })).rejects.toThrow('api');
    expect(api.replaceNamespacedSecret).not.toHaveBeenCalled();
  });

  it('decodes data on get and maps 404 to null', async () => {
    const api = mockApi();
    api.readNamespacedSecret.mockResolvedValueOnce({ data: { value: Buffer.from('hello').toString('base64') } });
    const s = new KubeSecretStore(asApi(api), 'ns');
    expect(await s.get('s-1')).toEqual({ value: 'hello' });
    api.readNamespacedSecret.mockRejectedValueOnce(apiError(404));
    expect(await s.get('s-1')).toBeNull();
  });

  it('ignores 404 on delete and rejects unsafe names before any call', async () => {
    const api = mockApi();
    api.deleteNamespacedSecret.mockRejectedValue(apiError(404));
    const s = new KubeSecretStore(asApi(api), 'ns');
    await s.delete('s-1');
    await expect(s.put('../x', {})).rejects.toThrow('invalid secret name');
    expect(api.createNamespacedSecret).not.toHaveBeenCalled();
  });
});

describe('createSecretStore', () => {
  const base = {
    PUBLIC_ORIGIN: 'http://localhost:5173',
    DATABASE_APP_URL: 'x',
    DATABASE_OWNER_URL: 'x',
    DATABASE_ADMIN_URL: 'x',
    TEMPORAL_ADDRESS: 'x',
    TEMPORAL_NAMESPACE: 'x',
    BETTER_AUTH_SECRET: 'x'.repeat(32),
    RUNNER_IMAGE: 'x',
  };
  it('uses the file store in fake mode', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sec-'));
    const store = createSecretStore(parseConfig({ ...base, KUBE_MODE: 'fake', FAKE_STATE_DIR: dir }));
    expect(store).toBeInstanceOf(FileSecretStore);
    await store.put('a-1', { value: 'x' });
    expect(await readdir(join(dir, 'secrets'))).toEqual(['a-1.json']);
  });
});

describe.each([
  ['memory', async () => new MemorySecretStore()],
  ['file', async () => new FileSecretStore(join(await mkdtemp(join(tmpdir(), 'sec-')), 'secrets'))],
])('%s store, versioned replace', (_n, make) => {
  it('replaces at the current version and gives the next read a new one', async () => {
    const s = await make();
    expect(await s.getVersioned('a-1')).toBeNull();
    await s.put('a-1', { value: 'v1' });
    const first = (await s.getVersioned('a-1'))!;
    expect(first.data).toEqual({ value: 'v1' });
    expect(await s.replaceIfVersion('a-1', { value: 'v2' }, first.version)).toBe('replaced');
    const second = (await s.getVersioned('a-1'))!;
    expect(second.data).toEqual({ value: 'v2' });
    expect(second.version).not.toBe(first.version);
  });

  it('refuses a stale version, also after a put or a delete, and leaves the data', async () => {
    const s = await make();
    await s.put('a-1', { value: 'v1' });
    const { version } = (await s.getVersioned('a-1'))!;
    await s.put('a-1', { value: 'typed-by-a-person' });
    expect(await s.replaceIfVersion('a-1', { value: 'refreshed' }, version)).toBe('conflict');
    expect(await s.get('a-1')).toEqual({ value: 'typed-by-a-person' });
    const current = (await s.getVersioned('a-1'))!.version;
    await s.delete('a-1');
    expect(await s.replaceIfVersion('a-1', { value: 'refreshed' }, current)).toBe('conflict');
    expect(await s.get('a-1')).toBeNull();
    await s.put('a-1', { value: 'new' });
    expect(await s.replaceIfVersion('a-1', { value: 'refreshed' }, current)).toBe('conflict');
  });

  it('lets one of two racing writers win', async () => {
    const s = await make();
    await s.put('a-1', { value: 'v1' });
    const { version } = (await s.getVersioned('a-1'))!;
    const results = await Promise.all(['x', 'y'].map((value) => s.replaceIfVersion('a-1', { value }, version)));
    expect([...results].sort()).toEqual(['conflict', 'replaced']);
    expect(await s.get('a-1')).toEqual({ value: results[0] === 'replaced' ? 'x' : 'y' });
  });
});

describe('KubeSecretStore versioned replace', () => {
  const data = { value: Buffer.from('v1').toString('base64') };
  const api = (over: Record<string, unknown>) => over as unknown as SecretsApi;

  it('reads the resourceVersion and sends it back on replace', async () => {
    const replace = vi.fn().mockResolvedValue({});
    const read = vi.fn().mockResolvedValue({ metadata: { resourceVersion: '41' }, data });
    const s = new KubeSecretStore(api({ readNamespacedSecret: read, replaceNamespacedSecret: replace }), 'app');
    expect(await s.getVersioned('a-1')).toEqual({ data: { value: 'v1' }, version: '41' });
    expect(await s.replaceIfVersion('a-1', { value: 'v2' }, '41')).toBe('replaced');
    expect(replace.mock.calls[0]?.[0].body.metadata.resourceVersion).toBe('41');
    expect(replace.mock.calls[0]?.[0].body.stringData).toEqual({ value: 'v2' });
  });

  it('answers conflict on 409 and 404, and passes other errors on', async () => {
    for (const code of [409, 404]) {
      const s = new KubeSecretStore(api({ replaceNamespacedSecret: vi.fn().mockRejectedValue({ code }) }), 'app');
      expect(await s.replaceIfVersion('a-1', { value: 'v2' }, '1')).toBe('conflict');
    }
    const s = new KubeSecretStore(api({ replaceNamespacedSecret: vi.fn().mockRejectedValue({ code: 500 }) }), 'app');
    await expect(s.replaceIfVersion('a-1', { value: 'v2' }, '1')).rejects.toEqual({ code: 500 });
  });
});
