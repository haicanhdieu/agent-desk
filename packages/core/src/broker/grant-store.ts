import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CoreV1Api, KubeConfig } from '@kubernetes/client-node';
import { z } from 'zod';
import type { Clock } from '../clock';
import type { Config } from '../config';
import { assertSecretName } from '../secrets/secret-store';
import { decodeGrantSecret, encodeGrantSecret, grantSecretName, type Grant, type GrantSubject } from './grant';

export interface GrantBackend {
  namespace: string;
  put(name: string, data: Record<string, string>, labels: Record<string, string>): Promise<void>;
  get(name: string): Promise<Record<string, string> | null>;
  delete(name: string): Promise<void>;
  list(o?: { limit?: number }): Promise<{ name: string; labels: Record<string, string> }[]>;
}

const KIND_LABEL = 'agentdesk/kind';
const ORG_LABEL = 'agentdesk/org-id';
const RUN_LABEL = 'agentdesk/run-id';
const SETUP_TEST_LABEL = 'agentdesk/setup-test-id';

function statusOf(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  if ('code' in err && typeof err.code === 'number') return err.code;
  if ('statusCode' in err && typeof err.statusCode === 'number') return err.statusCode;
  return undefined;
}

export type GrantSecretsApi = Pick<
  CoreV1Api,
  | 'createNamespacedSecret'
  | 'replaceNamespacedSecret'
  | 'readNamespacedSecret'
  | 'deleteNamespacedSecret'
  | 'listNamespacedSecret'
>;

/** Grants as Kubernetes Secrets in the broker-only namespace (create-or-replace). */
export class KubeGrantBackend implements GrantBackend {
  constructor(
    private readonly api: GrantSecretsApi,
    readonly namespace: string,
  ) {}

  async put(name: string, data: Record<string, string>, labels: Record<string, string>): Promise<void> {
    assertSecretName(name);
    const body = {
      metadata: { name, namespace: this.namespace, labels: { ...labels } },
      type: 'Opaque',
      stringData: data,
    };
    try {
      await this.api.createNamespacedSecret({ namespace: this.namespace, body });
    } catch (err) {
      if (statusOf(err) !== 409) throw err;
      await this.api.replaceNamespacedSecret({ name, namespace: this.namespace, body });
    }
  }

  async get(name: string): Promise<Record<string, string> | null> {
    assertSecretName(name);
    try {
      const secret = await this.api.readNamespacedSecret({ name, namespace: this.namespace });
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(secret.data ?? {})) out[k] = Buffer.from(v, 'base64').toString('utf8');
      return out;
    } catch (err) {
      if (statusOf(err) === 404) return null;
      throw err;
    }
  }

  async delete(name: string): Promise<void> {
    assertSecretName(name);
    try {
      await this.api.deleteNamespacedSecret({ name, namespace: this.namespace });
    } catch (err) {
      if (statusOf(err) !== 404) throw err;
    }
  }

  async list(o: { limit?: number } = {}): Promise<{ name: string; labels: Record<string, string> }[]> {
    const res = await this.api.listNamespacedSecret({
      namespace: this.namespace,
      labelSelector: `${KIND_LABEL}=grant`,
      ...(o.limit !== undefined ? { limit: o.limit } : {}),
    });
    const out: { name: string; labels: Record<string, string> }[] = [];
    for (const item of res.items) {
      const name = item.metadata?.name;
      if (name !== undefined) out.push({ name, labels: { ...(item.metadata?.labels ?? {}) } });
    }
    return out;
  }
}

const FileEntry = z.strictObject({
  labels: z.record(z.string(), z.string()),
  data: z.record(z.string(), z.string()),
});

/** Local-dev backend (KUBE_MODE=fake): one JSON file per grant, mode 0600 in a 0700 directory, written atomically. */
export class FileGrantBackend implements GrantBackend {
  constructor(
    private readonly dir: string,
    readonly namespace: string,
  ) {}

  private path(name: string): string {
    assertSecretName(name);
    return join(this.dir, `${name}.json`);
  }

  private async read(file: string): Promise<z.infer<typeof FileEntry> | null> {
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch (err) {
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT') return null;
      throw err;
    }
    // Parse errors can quote the stored value: never let them through.
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('corrupt grant file');
    }
    const entry = FileEntry.safeParse(parsed);
    if (!entry.success) throw new Error('corrupt grant file');
    return entry.data;
  }

  async put(name: string, data: Record<string, string>, labels: Record<string, string>): Promise<void> {
    const target = this.path(name);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700);
    const tmp = join(this.dir, `.${name}.${randomUUID()}.tmp`);
    try {
      await writeFile(tmp, JSON.stringify({ labels, data }), { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, target);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }

  async get(name: string): Promise<Record<string, string> | null> {
    return (await this.read(this.path(name)))?.data ?? null;
  }

  async delete(name: string): Promise<void> {
    await rm(this.path(name), { force: true });
  }

  async list(): Promise<{ name: string; labels: Record<string, string> }[]> {
    let files: string[];
    try {
      files = await readdir(this.dir);
    } catch (err) {
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT') return [];
      throw err;
    }
    const out: { name: string; labels: Record<string, string> }[] = [];
    for (const f of files) {
      if (!f.endsWith('.json') || f.startsWith('.')) continue;
      const entry = await this.read(join(this.dir, f));
      if (entry !== null) out.push({ name: f.slice(0, -'.json'.length), labels: entry.labels });
    }
    return out;
  }
}

export function createGrantBackend(
  config: Pick<Config, 'KUBE_MODE' | 'KUBECONFIG' | 'FAKE_STATE_DIR' | 'BROKER_NAMESPACE'>,
): GrantBackend {
  if (config.KUBE_MODE === 'fake') {
    return new FileGrantBackend(join(config.FAKE_STATE_DIR, 'grants'), config.BROKER_NAMESPACE);
  }
  const kc = new KubeConfig();
  if (config.KUBE_MODE === 'incluster') kc.loadFromCluster();
  else if (config.KUBECONFIG) kc.loadFromFile(config.KUBECONFIG);
  else kc.loadFromDefault();
  return new KubeGrantBackend(kc.makeApiClient(CoreV1Api), config.BROKER_NAMESPACE);
}

/** In-memory backend for tests and for code that must not touch a cluster. */
export class MemoryGrantBackend implements GrantBackend {
  private readonly items = new Map<string, { data: Record<string, string>; labels: Record<string, string> }>();
  constructor(readonly namespace: string = 'memory') {}

  put(name: string, data: Record<string, string>, labels: Record<string, string>): Promise<void> {
    this.items.set(name, { data: { ...data }, labels: { ...labels } });
    return Promise.resolve();
  }
  get(name: string): Promise<Record<string, string> | null> {
    const item = this.items.get(name);
    return Promise.resolve(item === undefined ? null : { ...item.data });
  }
  delete(name: string): Promise<void> {
    this.items.delete(name);
    return Promise.resolve();
  }
  list(): Promise<{ name: string; labels: Record<string, string> }[]> {
    return Promise.resolve([...this.items].map(([name, i]) => ({ name, labels: { ...i.labels } })));
  }
}

export class GrantWriter {
  constructor(private readonly backend: GrantBackend) {}

  async write(grant: Grant): Promise<void> {
    const name = grantSecretName(grant.orgId, grant.subject, grant.subjectId);
    const labels = {
      [KIND_LABEL]: 'grant',
      [ORG_LABEL]: grant.orgId,
      [grant.subject === 'run' ? RUN_LABEL : SETUP_TEST_LABEL]: grant.subjectId,
    };
    await this.backend.put(name, encodeGrantSecret(grant), labels);
  }

  remove(orgId: string, subject: GrantSubject, subjectId: string): Promise<void> {
    return this.backend.delete(grantSecretName(orgId, subject, subjectId));
  }

  async list(): Promise<{ orgId: string; subject: GrantSubject; subjectId: string; name: string }[]> {
    const out: { orgId: string; subject: GrantSubject; subjectId: string; name: string }[] = [];
    for (const { name, labels } of await this.backend.list()) {
      const orgId = labels[ORG_LABEL];
      const runId = labels[RUN_LABEL];
      const testId = labels[SETUP_TEST_LABEL];
      if (orgId === undefined) continue;
      if (runId !== undefined) out.push({ orgId, subject: 'run', subjectId: runId, name });
      else if (testId !== undefined) out.push({ orgId, subject: 'setup-test', subjectId: testId, name });
    }
    return out;
  }
}

/** Most entries the reader keeps; at the cap the oldest entry is dropped, so a pod cannot grow it by asking for many names. */
export const GRANT_CACHE_MAX = 1000;

/** Reads grants through a short in-memory cache; a rotated or removed grant shows within `ttlMs`. Never logs a value. */
export class GrantReader {
  private readonly cache = new Map<string, { grant: Grant | null; at: number }>();
  private readonly inflight = new Map<string, Promise<Grant | null>>();
  constructor(
    private readonly backend: GrantBackend,
    private readonly o: { ttlMs: number; clock: Clock },
  ) {}

  /** How many entries the cache holds. */
  get size(): number {
    return this.cache.size;
  }

  async read(name: string): Promise<Grant | null> {
    const now = this.o.clock.now().getTime();
    const hit = this.cache.get(name);
    if (hit !== undefined) {
      if (now - hit.at < this.o.ttlMs) return hit.grant;
      this.cache.delete(name);
    }
    // Concurrent reads of one name share one backend call.
    const pending = this.inflight.get(name);
    if (pending !== undefined) return pending;
    const load = this.load(name, now).finally(() => this.inflight.delete(name));
    this.inflight.set(name, load);
    return load;
  }

  /**
   * Reads the backend now, ignoring any cached entry, and refreshes the cache with the answer. For a caller that
   * decides on whether a grant exists (a removed grant must not look present for `ttlMs`).
   */
  async readFresh(name: string): Promise<Grant | null> {
    this.cache.delete(name);
    return this.load(name, this.o.clock.now().getTime());
  }

  private async load(name: string, now: number): Promise<Grant | null> {
    const data = await this.backend.get(name);
    let grant: Grant | null = null;
    if (data !== null) {
      try {
        grant = decodeGrantSecret(data);
      } catch {
        // Parse errors can quote the stored value.
        throw new Error('grant secret is unreadable');
      }
    }
    // At the cap the oldest entry goes, so a flood of made-up names never drops every real grant at once.
    while (this.cache.size >= GRANT_CACHE_MAX) {
      const oldest = this.cache.keys().next();
      if (oldest.done === true) break;
      this.cache.delete(oldest.value);
    }
    this.cache.set(name, { grant, at: now });
    return grant;
  }
}
