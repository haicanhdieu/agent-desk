import { BlockedSiteProfile, NetworkProfile } from '@agentdesk/contracts';
import { z } from 'zod';

const REMEMBERED = 10_000;

/** One refused site as the gateway logs it. An unknown profile parses as none. */
export interface BlockedReport {
  host: string;
  kind: 'site' | 'path';
  profile?: NetworkProfile | undefined;
}

export const BlockedReport: z.ZodType<BlockedReport> = z.object({
  host: z.string().min(1).max(253),
  kind: BlockedSiteProfile.shape.kind,
  profile: NetworkProfile.optional().catch(undefined),
});

/**
 * Writes one line per site and kind, among the last 10,000 written, naming the profile of the socket it serves. The
 * worker reads these lines from the pod log.
 */
export function createBlockedLog(
  write: (line: string) => void,
  profile: NetworkProfile,
): (site: Pick<BlockedReport, 'host' | 'kind'>) => void {
  const seen = new Set<string>();
  return ({ host, kind }) => {
    const key = `${kind} ${host}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (seen.size > REMEMBERED) seen.delete(seen.values().next().value ?? '');
    write(JSON.stringify({ blocked: { host, kind, profile } }));
  };
}
