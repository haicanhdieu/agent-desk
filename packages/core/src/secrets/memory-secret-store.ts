import { assertSecretName, type SecretStore } from './secret-store';

/** In-memory store for tests. */
export class MemorySecretStore implements SecretStore {
  private readonly items = new Map<string, Record<string, string>>();
  // Kept after a delete, so a secret made again never repeats an old version.
  private readonly versions = new Map<string, number>();

  private set(name: string, data: Record<string, string>): void {
    this.items.set(name, { ...data });
    this.versions.set(name, (this.versions.get(name) ?? 0) + 1);
  }

  async put(name: string, data: Record<string, string>): Promise<void> {
    assertSecretName(name);
    this.set(name, data);
  }
  async getVersioned(name: string): Promise<{ data: Record<string, string>; version: string } | null> {
    const data = await this.get(name);
    return data === null ? null : { data, version: String(this.versions.get(name)) };
  }
  async replaceIfVersion(
    name: string,
    data: Record<string, string>,
    version: string,
  ): Promise<'replaced' | 'conflict'> {
    assertSecretName(name);
    if (!this.items.has(name) || String(this.versions.get(name)) !== version) return 'conflict';
    this.set(name, data);
    return 'replaced';
  }
  async get(name: string): Promise<Record<string, string> | null> {
    assertSecretName(name);
    const v = this.items.get(name);
    return v ? { ...v } : null;
  }
  async delete(name: string): Promise<void> {
    assertSecretName(name);
    this.items.delete(name);
  }
  /** Test helper: names currently stored. */
  names(): string[] {
    return [...this.items.keys()];
  }
}
