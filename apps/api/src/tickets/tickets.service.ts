import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { inboundEvents, projects, runs, withOrg, type Db } from '@agentdesk/db';
import type { PrState, PrStatesResponse } from '@agentdesk/contracts';
import { ConnectionUnavailableError, type PluginHost } from '@agentdesk/core';
import type { OrgContext } from '../auth/org-context';
import { LOGGER } from '../common/logger';
import { DB } from '../db/db.module';
import { NoRepositoryException } from '../common/no-repository';
import { PLUGIN_HOST } from '../providers/plugin-host.module';
import { PR_STATE_LOOKUP, PrStateCache, UNRESOLVED, type PrStateLookupOptions } from './pr-state-cache';

/** Rejects with a plain error after `ms`; the timer is always cleared and the losing promise's rejection is absorbed. */
async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  work.catch(() => undefined);
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The forms a ticket number is stored under on a run or an event: the bare number, or the provider's `#<number>` ref
 * (the web asks by number, a plugin writes its own ref style).
 */
const stored = (numbers: string[]): string[] => numbers.flatMap((n) => [n, `#${n}`]);

@Injectable()
export class TicketsService {
  private readonly cache: PrStateCache;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(PLUGIN_HOST) private readonly host: PluginHost,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(PR_STATE_LOOKUP) private readonly opts: PrStateLookupOptions,
  ) {
    this.cache = new PrStateCache(opts.clock, opts);
  }

  /**
   * Live states of the project's PR tickets among `refs`. Only refs the project knows (a PR run, or any ignored
   * inbound event) are looked up, in the project's own repo. A failed or slow lookup leaves those refs out.
   */
  async prStates(org: OrgContext, projectId: string, refs: string[]): Promise<PrStatesResponse> {
    const { row, known } = await withOrg(this.db, org.orgId, async (tx) => {
      const [project] = await tx
        .select({
          repoPath: projects.repoPath,
          codeConnectionId: projects.codeConnectionId,
        })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);
      if (!project) throw new NotFoundException('Project not found');
      if (project.codeConnectionId === null) throw new NoRepositoryException();
      const fromRuns = await tx
        .select({ ref: runs.ticketRef })
        .from(runs)
        .where(and(eq(runs.projectId, projectId), eq(runs.ticketKind, 'pr'), inArray(runs.ticketRef, stored(refs))));
      const set = new Set<string>();
      for (const r of fromRuns) if (r.ref !== null) set.add(r.ref);
      const isKnown = (r: string) => set.has(r) || set.has(`#${r}`);
      // Only look up refs the runs did not match; the ignored-event lookup uses inbound_events_project_ticket_ref_ignored_idx.
      const unmatched = refs.filter((r) => !isKnown(r));
      if (unmatched.length > 0) {
        const fromEvents = await tx
          .select({ ref: inboundEvents.ticketRef })
          .from(inboundEvents)
          .where(
            and(
              eq(inboundEvents.projectId, projectId),
              sql`starts_with(${inboundEvents.outcome}, 'ignored_')`,
              inArray(inboundEvents.ticketRef, stored(unmatched)),
            ),
          );
        for (const r of fromEvents) if (r.ref !== null) set.add(r.ref);
      }
      return { row: project, known: refs.filter(isKnown) };
    });

    const states = new Map<string, PrState>();
    const misses: string[] = [];
    for (const ref of known) {
      const hit = this.cache.get(projectId, ref);
      if (hit === UNRESOLVED) continue;
      if (hit) states.set(ref, hit);
      else misses.push(ref);
    }

    if (misses.length > 0) {
      try {
        // PR states come from the project's code connection (the repository's host), with the refs as given.
        const found = await withTimeout(this.lookup(org.orgId, row, misses), this.opts.timeoutMs);
        const unresolved = new Set(found.unresolved);
        for (const ref of misses) {
          const state = found.states[ref];
          if (state === undefined) {
            // Only a ref the provider ruled on is remembered (for the TTL); a partial answer is asked again.
            if (unresolved.has(ref)) this.cache.set(projectId, ref, UNRESOLVED);
            continue;
          }
          states.set(ref, state);
          this.cache.set(projectId, ref, state);
        }
      } catch (err) {
        // Name only: provider text and tokens can ride in a message.
        this.logger.warn(
          { projectId, refs: misses.length, err: err instanceof Error ? err.name : 'unknown' },
          'pr states unavailable',
        );
      }
    }

    return {
      items: known.flatMap((ref) => {
        const prState = states.get(ref);
        return prState === undefined ? [] : [{ ref, prState }];
      }),
    };
  }

  private async lookup(
    orgId: string,
    row: { repoPath: string; codeConnectionId: string | null },
    refs: string[],
  ): Promise<{ states: Record<string, PrState>; unresolved: string[] }> {
    if (row.codeConnectionId === null) throw new NoRepositoryException();
    const bound = await this.host.load(orgId, row.codeConnectionId);
    if (!bound) throw new ConnectionUnavailableError();
    return bound.code().changeRequestStates({ repoPath: row.repoPath, refs });
  }
}
