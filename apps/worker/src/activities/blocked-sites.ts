import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { blockedSiteProfiles, type NetworkProfile } from '@agentdesk/contracts';
import { BlockedReport, GATEWAY_CONTAINER, type KubeGateway } from '@agentdesk/core';
import { notifyRunStatus, runBlockedSites, runs, setupTestEvents, setupTests, withOrg, type Db } from '@agentdesk/db';
import { currentSeq } from './run-events';
import { appendBlockedSiteEvents } from './setup-test-events';
import type { SetupTestRef } from './setup-test.activities';

/** Where the sites a locked pod was refused are stored. Adding a stored site again changes nothing. */
export interface BlockedSiteSink {
  add(sites: readonly BlockedReport[]): Promise<void>;
}

/** Rows of one insert, well under Postgres's limit of bound values. */
const INSERT_ROWS = 1_000;

type Kind = BlockedReport['kind'];

/** What a batch says of one host: its widest kind, and the kind per network profile. */
interface Site {
  host: string;
  kind: Kind;
  profiles: Partial<Record<NetworkProfile, Kind>>;
}

const wider = (a: Kind | undefined, b: Kind): Kind => (a === 'site' ? a : b);

/** One report per host and profile: a host refused as a whole site stays one, whatever paths were refused too. */
function widest(sites: readonly BlockedReport[], into = new Map<string, BlockedReport>()) {
  for (const report of sites) {
    const key = `${report.profile ?? ''} ${report.host}`;
    into.set(key, { ...report, kind: wider(into.get(key)?.kind, report.kind) });
  }
  return into;
}

function byHost(sites: readonly BlockedReport[]): Site[] {
  const hosts = new Map<string, Site>();
  for (const { host, kind, profile } of sites) {
    const site = hosts.get(host) ?? { host, kind, profiles: {} };
    hosts.set(host, site);
    site.kind = wider(site.kind, kind);
    if (profile) site.profiles[profile] = wider(site.profiles[profile], kind);
  }
  return [...hosts.values()];
}

export function runBlockedSiteSink(db: Db, ref: { orgId: string; projectId: string; runId: string }): BlockedSiteSink {
  return {
    add: (sites) =>
      withOrg(db, ref.orgId, async (tx) => {
        // The row lock serialises two followers of one run, so the count moves once per stored site.
        const [run] = await tx
          .select({ id: runs.id })
          .from(runs)
          .where(and(eq(runs.id, ref.runId), eq(runs.projectId, ref.projectId)))
          .for('update');
        if (!run) return;
        const all = byHost(sites);
        let added = 0;
        for (let from = 0; from < all.length; from += INSERT_ROWS) {
          const chunk = all.slice(from, from + INSERT_ROWS);
          const stored = await tx
            .select({ host: runBlockedSites.host, profileKinds: runBlockedSites.profileKinds })
            .from(runBlockedSites)
            .where(
              and(
                eq(runBlockedSites.runId, ref.runId),
                eq(runBlockedSites.projectId, ref.projectId),
                inArray(
                  runBlockedSites.host,
                  chunk.map((site) => site.host),
                ),
              ),
            );
          const before = new Map(stored.map((row) => [row.host, blockedSiteProfiles(row.profileKinds)]));
          const written = await tx
            .insert(runBlockedSites)
            .values(
              chunk.map(({ host, kind, profiles }) => {
                const profileKinds = { ...profiles };
                for (const was of before.get(host) ?? []) {
                  const now = profileKinds[was.profile];
                  if (now) profileKinds[was.profile] = wider(was.kind, now);
                }
                return { orgId: ref.orgId, projectId: ref.projectId, runId: ref.runId, host, kind, profileKinds };
              }),
            )
            .onConflictDoUpdate({
              target: [runBlockedSites.runId, runBlockedSites.host],
              // `||` keeps the stored keys this worker does not know.
              set: {
                kind: sql`case when excluded.kind = 'site' then 'site' else ${runBlockedSites.kind} end`,
                profileKinds: sql`${runBlockedSites.profileKinds} || excluded.profile_kinds`,
              },
              setWhere: sql`(${runBlockedSites.kind} = 'path' and excluded.kind = 'site')
                or not ${runBlockedSites.profileKinds} @> excluded.profile_kinds`,
            })
            // `xmax` is 0 only on a row this statement inserted, not on one it updated.
            .returning({ inserted: sql<boolean>`(xmax = 0)` });
          added += written.filter((row) => row.inserted).length;
        }
        if (added === 0) return;
        await tx
          .update(runs)
          .set({ blockedSiteCount: sql`${runs.blockedSiteCount} + ${added}` })
          .where(and(eq(runs.id, ref.runId), eq(runs.projectId, ref.projectId)));
        await notifyRunStatus(tx, { orgId: ref.orgId, runId: ref.runId, seq: await currentSeq(tx, ref.runId) });
      }),
  };
}

export function setupTestBlockedSiteSink(db: Db, ref: SetupTestRef): BlockedSiteSink {
  return {
    add: (sites) =>
      withOrg(db, ref.orgId, async (tx) => {
        const [test] = await tx
          .select({ id: setupTests.id })
          .from(setupTests)
          .where(eq(setupTests.id, ref.setupTestId))
          .for('update');
        if (!test) return;
        const stored = await tx
          .select({ host: sql<string>`${setupTestEvents.payload} ->> 'host'` })
          .from(setupTestEvents)
          .where(
            and(
              eq(setupTestEvents.setupTestId, ref.setupTestId),
              sql`${setupTestEvents.payload} ->> 'kind' = 'blocked_site'`,
            ),
          );
        const known = new Set(stored.map((row) => row.host));
        await appendBlockedSiteEvents(
          tx,
          ref.orgId,
          ref.setupTestId,
          byHost(sites).filter((site) => !known.has(site.host)),
        );
      }),
  };
}

const BlockedLine = z.object({ blocked: BlockedReport });

/** A DNS name, one label included, or an IPv4 address; or a bracketed or bare IPv6 address. */
const HOST = /^(?:[a-z0-9_-]{1,63}(?:\.[a-z0-9_-]{1,63})*\.?|\[?[0-9a-f.]*:[0-9a-f:.]*\]?)$/i;

/**
 * The site of one gateway log line, or null for any other line. The name comes from code in the pod: only a host name
 * or address gets through, redacted.
 */
function blockedSiteOf(line: string, redact: (text: string) => string): BlockedReport | null {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return null;
  }
  const parsed = BlockedLine.safeParse(json);
  if (!parsed.success) return null;
  const { host, kind, profile } = parsed.data.blocked;
  // Checked before lower-casing, which would fold some non-ASCII letters into ASCII ones; redacted before it too, so a
  // secret is matched in the case the line has it.
  return HOST.test(host) ? { host: redact(host).toLowerCase(), kind, profile } : null;
}

/** Follows the gateway log until it ends, at most one write a second, and flushes before it resolves. */
export async function followBlockedSites(o: {
  kube: KubeGateway;
  podName: string;
  signal: AbortSignal;
  sink: BlockedSiteSink;
  redact(text: string): string;
  intervalMs?: number;
}): Promise<void> {
  const intervalMs = o.intervalMs ?? 1_000;
  let pending = new Map<string, BlockedReport>();
  let timer: NodeJS.Timeout | undefined;
  let lastWrite = 0;
  let writing = Promise.resolve();
  let failure: { error: unknown } | undefined;
  // A failed write ends the read: the caller reads the log again, which a log that goes on would otherwise never allow.
  const failed = new AbortController();
  const signal = AbortSignal.any([o.signal, failed.signal]);

  const write = (): Promise<void> => {
    clearTimeout(timer);
    timer = undefined;
    writing = writing.then(async () => {
      if (pending.size === 0 || failure) return;
      const batch = [...pending.values()];
      pending = new Map();
      lastWrite = Date.now();
      try {
        await o.sink.add(batch);
      } catch (error) {
        failure = { error };
        failed.abort();
      }
    });
    return writing;
  };

  try {
    for await (const line of o.kube.streamLogs(o.podName, signal, GATEWAY_CONTAINER)) {
      const site = blockedSiteOf(line, (text) => o.redact(text));
      if (!site) continue;
      widest([site], pending);
      timer ??= setTimeout(() => void write(), Math.max(0, lastWrite + intervalMs - Date.now()));
    }
  } catch (err) {
    if (!signal.aborted) throw err;
  } finally {
    await write();
  }
  if (failure) throw failure.error;
}
