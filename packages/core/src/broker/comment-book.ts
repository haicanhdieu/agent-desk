import { createHash } from 'node:crypto';

export interface CommentRun {
  orgId: string;
  projectId: string;
  runId: string;
}

/** The ids of created comments one broker replica has seen, per collect key, until the worker collects them. */
export interface CommentBook {
  add(collectKey: string, run: CommentRun, id: string): void;
  list(collectKey: string): (CommentRun & { ids: string[] }) | null;
}

/**
 * A bounded memory: an id is kept `ttlMs`, at most `perKey` per collect key and `total` overall, the oldest going
 * first. Reading deletes nothing. Only the SHA-256 of a key is held.
 */
export function createCommentBook(o: { now(): number; ttlMs?: number; perKey?: number; total?: number }): CommentBook {
  const { ttlMs = 3_600_000, perKey = 100, total = 10_000 } = o;
  const keys = new Map<string, { run: CommentRun; ids: Set<string> }>();
  /** Every id held, oldest first. */
  const order = new Map<string, { key: string; id: string; at: number }>();
  const hash = (collectKey: string): string => createHash('sha256').update(collectKey).digest('hex');

  const drop = (key: string, id: string): void => {
    order.delete(`${key} ${id}`);
    const entry = keys.get(key);
    entry?.ids.delete(id);
    if (entry?.ids.size === 0) keys.delete(key);
  };

  const expire = (): void => {
    const now = o.now();
    for (const held of order.values()) {
      if (now - held.at < ttlMs) return;
      drop(held.key, held.id);
    }
  };

  return {
    add(collectKey, run, id) {
      expire();
      const key = hash(collectKey);
      drop(key, id);
      const entry = keys.get(key) ?? { run, ids: new Set<string>() };
      keys.set(key, entry);
      entry.ids.add(id);
      order.set(`${key} ${id}`, { key, id, at: o.now() });
      for (const oldest of entry.ids) {
        if (entry.ids.size <= perKey) break;
        drop(key, oldest);
      }
      for (const oldest of order.values()) {
        if (order.size <= total) break;
        drop(oldest.key, oldest.id);
      }
    },
    list(collectKey) {
      expire();
      const entry = keys.get(hash(collectKey));
      return entry === undefined ? null : { ...entry.run, ids: [...entry.ids] };
    },
  };
}
