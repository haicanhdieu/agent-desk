import { isDeskAuthor, type BoundCode } from '@agentdesk/core';
import { runChangeRequests, runs, withOrg, type Db } from '@agentdesk/db';
import { and, eq, sql } from 'drizzle-orm';
import type { RunContext } from './run.activities';

/** Most change requests one run can store. */
export const MAX_CHANGE_REQUESTS_PER_RUN = 20;
/**
 * A pod cannot drive more calls to the code host than these in one follow, however many links it reports: at most
 * `MAX_LOOKUPS` while the log is followed, then one for each link still pending at its end.
 */
const MAX_PENDING = 20;
const MAX_LOOKUPS = 60;
/** Distinct links one follow takes; each is remembered, so a pod cannot grow the worker's memory by reporting more. */
const MAX_LINKS = 100;
const LINK_MAX = 500;
/**
 * The time the last try may wait for the code host. It runs after the follow stopped heartbeating, so it must end well
 * inside the activity's 60 s heartbeat timeout.
 */
const LAST_TRY_MS = 20_000;

export interface ChangeRequestRow {
  url: string;
  /** The ref as the code plugin gives it. */
  ref: string;
}

export const isHttpsLink = (url: string): boolean =>
  url.length <= LINK_MAX && URL.canParse(url) && new URL(url).protocol === 'https:';

/**
 * Stores change requests this run created (ADR 0106); org, project and run come from the followed run, never from what
 * reported them. A change request has one run: a broker report takes over a hook's row, a hook report never changes a
 * stored one. At most `MAX_CHANGE_REQUESTS_PER_RUN` per run.
 */
export async function storeRunChangeRequests(
  db: Db,
  ctx: RunContext,
  found: ChangeRequestRow[],
  source: 'broker' | 'hook',
): Promise<{ dropped: number }> {
  if (found.length === 0) return { dropped: 0 };
  return withOrg(db, ctx.orgId, async (tx) => {
    // The run row is locked first, so two stores at once cannot both count the same free room.
    await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, ctx.runId)).for('no key update');
    const own = await tx
      .select({ url: runChangeRequests.url })
      .from(runChangeRequests)
      .where(and(eq(runChangeRequests.projectId, ctx.projectId), eq(runChangeRequests.runId, ctx.runId)));
    const stored = new Set(own.map((r) => r.url));
    let dropped = 0;
    for (const { url, ref } of found) {
      if (!stored.has(url) && stored.size >= MAX_CHANGE_REQUESTS_PER_RUN) {
        dropped += 1;
        continue;
      }
      const insert = tx
        .insert(runChangeRequests)
        // The list is in the order stored, and `now()` is one value for the whole transaction.
        .values({
          orgId: ctx.orgId,
          projectId: ctx.projectId,
          runId: ctx.runId,
          url,
          ref,
          source,
          createdAt: sql`clock_timestamp()`,
        });
      const written = await (
        source === 'broker'
          ? insert.onConflictDoUpdate({
              target: [runChangeRequests.projectId, runChangeRequests.url],
              set: { runId: ctx.runId, ref, source },
              setWhere: sql`${runChangeRequests.source} = 'hook'`,
            })
          : insert.onConflictDoNothing()
      ).returning({ url: runChangeRequests.url });
      if (written.length > 0) stored.add(url);
    }
    return { dropped };
  });
}

export interface ReportedLinkTarget {
  /** The repository the run works on. */
  repoPath: string;
  /** When the run first started; a change request older than this is not its own. */
  startedAt: Date;
  code: Pick<BoundCode, 'changeRequestRefOf' | 'changeRequestOrigin'>;
}

/**
 * The links one follow of a run's pod reported as created (the run's hook, untrusted). Each is stored only after the
 * code host says it is a change request of the run's repository, created since the run started, by the desk's own
 * account. A link is kept until that can be decided. No method throws, and no link is logged.
 */
export interface ReportedLinks {
  report(links: string[]): Promise<void>;
  /**
   * Tries the kept links again. `last`: the follow ends, so each is tried even when the lookups are used up, and the
   * waiting on the code host (by a check already under way too) stops after `LAST_TRY_MS`.
   */
  retry(o?: { last?: boolean }): Promise<void>;
}

export function createReportedLinks(o: {
  /** Whether the broker collects this run's links, which makes a hook's report worth nothing; undefined: not known. */
  collected(): Promise<boolean | undefined>;
  /** Null: nothing can be checked (the organization is suspended, or the repository changed). */
  load(): Promise<ReportedLinkTarget | null>;
  botLogin: string;
  store(found: ChangeRequestRow[]): Promise<void>;
  warn(): void;
}): ReportedLinks {
  const pending = new Set<string>();
  const done = new Set<string>();
  let lookups = 0;
  let warned = false;
  let outOfTime = false;
  let cut: (() => void) | undefined;

  // Checks run one at a time, so there is one lookup to cut off.
  const ask = <T>(lookup: Promise<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      cut = () => reject(new Error('out of time'));
      lookup.then(resolve, reject);
    });

  const settle = (link: string): void => {
    pending.delete(link);
    done.add(link);
  };

  const warn = (): void => {
    if (warned) return;
    warned = true;
    o.warn();
  };

  const check = async (last: boolean): Promise<void> => {
    if (pending.size === 0) return;
    const collected = await o.collected();
    if (collected === undefined) return;
    if (collected) return [...pending].forEach(settle);
    const target = await o.load();
    if (target === null) return;
    const { code, repoPath } = target;
    // The host's times have whole seconds.
    const since = Math.floor(target.startedAt.getTime() / 1000) * 1000;
    for (const link of [...pending]) {
      const ref = isHttpsLink(link) ? (code.changeRequestRefOf?.({ repoPath, text: link }) ?? null) : null;
      if (ref === null || !code.changeRequestOrigin) {
        settle(link);
        continue;
      }
      // Not asked is not checked: it stays for the last try.
      if (outOfTime || (!last && lookups >= MAX_LOOKUPS)) continue;
      lookups += 1;
      // One link's failure must not keep the others from being checked; it stays pending.
      try {
        const origin = await ask(code.changeRequestOrigin({ repoPath, ref }));
        if (
          origin !== null &&
          Date.parse(origin.createdAt) >= since &&
          isDeskAuthor(origin, o.botLogin) &&
          isHttpsLink(origin.url)
        ) {
          await o.store([{ url: origin.url, ref }]);
        }
        settle(link);
      } catch {
        warn();
      }
    }
  };

  // One check at a time: a report and the timer's retry must not ask the code host about the same link twice.
  let running = Promise.resolve();
  const retry = (opts?: { last?: boolean }): Promise<void> => {
    // The time starts when the last try is asked for, not when its turn comes.
    if (opts?.last) {
      outOfTime = false;
      setTimeout(() => {
        outOfTime = true;
        cut?.();
      }, LAST_TRY_MS).unref();
    }
    running = running.then(() => check(opts?.last ?? false)).catch(warn);
    return running;
  };

  return {
    report(links) {
      for (const link of links) {
        if (done.has(link) || pending.has(link)) continue;
        if (done.size + pending.size >= MAX_LINKS) warn();
        else if (pending.size < MAX_PENDING) pending.add(link);
      }
      return retry();
    },
    retry,
  };
}
