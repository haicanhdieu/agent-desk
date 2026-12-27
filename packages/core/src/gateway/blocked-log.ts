import type { BlockedSite } from '@agentdesk/contracts';

const REMEMBERED = 10_000;

/** Writes one line per site and kind, among the last 10,000 written. The worker reads these lines from the pod log. */
export function createBlockedLog(write: (line: string) => void): (site: BlockedSite) => void {
  const seen = new Set<string>();
  return ({ host, kind }) => {
    const key = `${kind} ${host}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (seen.size > REMEMBERED) seen.delete(seen.values().next().value ?? '');
    write(JSON.stringify({ blocked: { host, kind } }));
  };
}
