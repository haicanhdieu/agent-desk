import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { assertSecretName, type SecretStore } from './secret-store';

const FileData = z.record(z.string(), z.string());
/** Where the file keeps the version of its last write. No secret key may hold `#`, so it cannot collide. */
const VERSION_KEY = '#version';

/** Local-dev store (KUBE_MODE=fake): one JSON file per secret, mode 0600 in a 0700 directory, written atomically. */
export class FileSecretStore implements SecretStore {
  constructor(private readonly dir: string) {}

  private queue: Promise<unknown> = Promise.resolve();

  /** One write at a time, so a compare and its swap are not split. Local dev only: one process writes. */
  private locked<T>(write: () => Promise<T>): Promise<T> {
    const next = this.queue.then(write, write);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async ensureDir(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700);
  }

  private path(name: string): string {
    assertSecretName(name);
    return join(this.dir, `${name}.json`);
  }

  async put(name: string, data: Record<string, string>): Promise<void> {
    await this.locked(() => this.write(name, data));
  }

  async getVersioned(name: string): Promise<{ data: Record<string, string>; version: string } | null> {
    const stored = await this.read(name);
    if (stored === null) return null;
    const { [VERSION_KEY]: version = '', ...data } = stored;
    return { data, version };
  }

  async replaceIfVersion(
    name: string,
    data: Record<string, string>,
    version: string,
  ): Promise<'replaced' | 'conflict'> {
    return this.locked(async () => {
      const current = await this.getVersioned(name);
      if (current === null || current.version !== version) return 'conflict';
      await this.write(name, data);
      return 'replaced';
    });
  }

  private async write(name: string, data: Record<string, string>): Promise<void> {
    const target = this.path(name);
    await this.ensureDir();
    const tmp = join(this.dir, `.${name}.${randomUUID()}.tmp`);
    try {
      await writeFile(tmp, JSON.stringify({ ...data, [VERSION_KEY]: randomUUID() }), { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, target);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }

  async get(name: string): Promise<Record<string, string> | null> {
    return (await this.getVersioned(name))?.data ?? null;
  }

  private async read(name: string): Promise<Record<string, string> | null> {
    const target = this.path(name);
    let raw: string;
    try {
      raw = await readFile(target, 'utf8');
    } catch (err) {
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT') return null;
      throw err;
    }
    // Never let a parse error through: JSON.parse and Zod messages can quote the stored value.
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('corrupt secret file');
    }
    const data = FileData.safeParse(parsed);
    if (!data.success) throw new Error('corrupt secret file');
    return data.data;
  }

  async delete(name: string): Promise<void> {
    await rm(this.path(name), { force: true });
  }
}
