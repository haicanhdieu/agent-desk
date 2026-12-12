import type { AgentModelsDto } from '@agentdesk/contracts';
import type { Clock } from '@agentdesk/core';

/** How long a live model list is served without asking the provider again. */
export const MODELS_CACHE_TTL_MS = 60_000;
const MAX_ENTRIES = 500;

interface Entry {
  readonly expiresAt: number;
  readonly value: AgentModelsDto;
}

/**
 * Key of one cached live list: the org, the agent (its own connection) and the stored credential
 * version and address. Saving a new credential or address changes the key, so a list fetched with an
 * old credential is never served for the new one, and one org never reads another's list.
 */
export function modelsCacheKey(parts: {
  orgId: string;
  agentId: string;
  credentialUpdatedAt: Date;
  baseUrl: string | null;
}): string {
  return JSON.stringify([parts.orgId, parts.agentId, parts.credentialUpdatedAt.getTime(), parts.baseUrl]);
}

/** Short-lived, bounded cache of live model lists; fallback answers are never kept. */
export class ModelsCache {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly clock: Clock,
    private readonly ttlMs: number = MODELS_CACHE_TTL_MS,
    private readonly maxEntries: number = MAX_ENTRIES,
  ) {}

  async get(key: string, load: () => Promise<AgentModelsDto>): Promise<AgentModelsDto> {
    const now = this.clock.now().getTime();
    const hit = this.entries.get(key);
    if (hit && hit.expiresAt > now) return hit.value;
    this.entries.delete(key);
    const value = await load();
    if (value.source === 'live') this.store(key, value, now);
    return value;
  }

  private store(key: string, value: AgentModelsDto, now: number): void {
    for (const [k, e] of this.entries) if (e.expiresAt <= now) this.entries.delete(k);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, { expiresAt: now + this.ttlMs, value });
  }
}
