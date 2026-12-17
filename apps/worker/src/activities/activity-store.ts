import { and, eq, sql } from 'drizzle-orm';
import {
  ACTIVITY_CAPS,
  type ActivityKind,
  type ActivityOp,
  type ActivitySource,
  type ActivityWireLine,
} from '@agentdesk/contracts';
import { runActivity, runActivityState, withOrg, type Db, type Tx } from '@agentdesk/db';
import { currentSeq } from './run-events';
import { dropSecretTail } from './transcript-store';

export interface ActivityContext {
  orgId: string;
  projectId: string;
  runId: string;
}

/** Same shape as `notifyRunStatus`: the payload is only a hint to re-read the run. */
type Notify = (tx: Tx, msg: { orgId: string; runId: string; seq: number }) => Promise<void>;

/** The kinds that have a capability and a per-run item cap; `focus` and `action` have neither (they are singletons). */
const CAP_KEY = { task: 'tasks', subagent: 'subagents', background: 'background' } as const;
const capKeyOf = (kind: ActivityKind): (typeof CAP_KEY)[keyof typeof CAP_KEY] | undefined =>
  kind === 'task' || kind === 'subagent' || kind === 'background' ? CAP_KEY[kind] : undefined;

const DEFAULT_SOURCE: Record<ActivityKind, ActivitySource> = {
  task: 'declared',
  focus: 'declared',
  subagent: 'delegated',
  background: 'delegated',
  action: 'observed',
};

const STORE_ATTEMPTS = 3;

/** `focus` and `action` are one row each per run, with the fixed id `current`. */
const SINGLETON_KINDS: ReadonlySet<ActivityKind> = new Set<ActivityKind>(['focus', 'action']);
const SINGLETON_ID = 'current';

/** The mark the runner's activity line puts at the end of text it cut. */
const RUNNER_CUT_MARK = '\u2026';

/** Whitespace controls become a space, every other control character (NUL included) is dropped. */
function stripControls(text: string): string {
  let out = '';
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 9 || c === 10 || c === 13) out += ' ';
    else if (c < 32 || (c >= 127 && c <= 159)) continue;
    else out += ch;
  }
  return out;
}

/**
 * Creates the writer of `run_activity` for one run's log stream. One `withOrg` transaction per wire line; it never
 * writes `run_events` or workflow history, and it has no per-provider branch: what an agent cannot report comes from
 * the capabilities its runner declares.
 */
export function createActivitySink(deps: {
  db: Db;
  /** Redacts the run's secrets; called before the text is cut, so a cut cannot split a secret. */
  redact: (text: string) => string;
  /** The run's known secrets so far; used to drop a fragment of one left at the runner's cut mark. */
  secrets?: () => string[];
  notify: Notify;
  now: () => Date;
  /** Never gets item text: ids and counts only. */
  warn(msg: string, fields: Record<string, unknown>): void;
}): {
  apply(ctx: ActivityContext, line: ActivityWireLine): Promise<void>;
  dropped(ctx: ActivityContext): Promise<void>;
} {
  const clean = (text: string): string => {
    // Redact the raw text first (a secret may hold a tab or newline), strip controls, redact again
    // (a NUL inside a secret hid it until now), then cut.
    let redacted = deps.redact(stripControls(deps.redact(text)));
    // The runner cuts long text before it gets here and ends it with the cut mark, so a secret that straddles the cut
    // no longer matches: drop a trailing fragment that could start one, keeping the mark.
    if (redacted.endsWith(RUNNER_CUT_MARK)) {
      const body = redacted.slice(0, -RUNNER_CUT_MARK.length);
      const kept = dropSecretTail(body, deps.secrets?.() ?? []);
      redacted = `${kept}${RUNNER_CUT_MARK}`;
    }
    return [...redacted].slice(0, ACTIVITY_CAPS.textChars).join('');
  };

  const ensureState = async (tx: Tx, ctx: ActivityContext): Promise<void> => {
    await tx
      .insert(runActivityState)
      .values({ runId: ctx.runId, orgId: ctx.orgId, projectId: ctx.projectId, capabilities: {} })
      .onConflictDoNothing();
  };

  const applyTx = async (tx: Tx, ctx: ActivityContext, line: ActivityWireLine): Promise<void> => {
    await ensureState(tx, ctx);
    // The state row serialises writers of one run.
    const [state] = await tx.select().from(runActivityState).where(eq(runActivityState.runId, ctx.runId)).for('update');
    if (!state) throw new Error('activity state row missing');
    const at = deps.now();
    const rev = state.rev + 1;
    const caps: Record<string, 'reported' | 'unsupported'> = { ...state.capabilities, ...(line.caps ?? {}) };
    const capsChanged = JSON.stringify(caps) !== JSON.stringify(state.capabilities);
    const counts = new Map<ActivityKind, number>();
    let written = 0;
    let dropped = 0;
    let capReached = state.capReached;

    const countOf = async (kind: ActivityKind): Promise<number> => {
      const known = counts.get(kind);
      if (known !== undefined) return known;
      const [n] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(runActivity)
        .where(and(eq(runActivity.runId, ctx.runId), eq(runActivity.kind, kind)));
      counts.set(kind, n?.n ?? 0);
      return n?.n ?? 0;
    };

    const applyOp = async (o: ActivityOp): Promise<void> => {
      const capKey = capKeyOf(o.kind);
      if (capKey && caps[capKey] === 'unsupported') {
        dropped += 1;
        return;
      }
      if (SINGLETON_KINDS.has(o.kind) && o.id !== SINGLETON_ID) {
        // Pod output is untrusted: one row per run for these kinds, so any other id is dropped, not stored.
        dropped += 1;
        return;
      }
      const terminal = o.status !== 'running';
      const [row] = await tx
        .select()
        .from(runActivity)
        .where(and(eq(runActivity.runId, ctx.runId), eq(runActivity.kind, o.kind), eq(runActivity.itemId, o.id)));
      if (row) {
        // A replayed or older op changes nothing; a closed item (paused run) is never reopened. The exception is the
        // singleton focus and action rows: a resumed run restarts its seq, and the latest line is all they hold.
        const reopen = SINGLETON_KINDS.has(o.kind) && row.status !== 'running' && !terminal;
        if (!reopen) {
          if (o.seq <= row.srcSeq) return;
          if (row.status !== 'running' && !terminal) return;
        }
        await tx
          .update(runActivity)
          .set({
            text: o.text !== undefined ? clean(o.text) : row.text,
            status: o.status,
            source: o.source ?? row.source,
            srcSeq: o.seq,
            startedAt: o.startedAt ? new Date(o.startedAt) : row.startedAt,
            endedAt: terminal ? new Date(o.endedAt ?? row.endedAt ?? at) : null,
            rev,
            updatedAt: at,
          })
          .where(and(eq(runActivity.runId, ctx.runId), eq(runActivity.kind, o.kind), eq(runActivity.itemId, o.id)));
        written += 1;
        return;
      }
      if (capKey) {
        const n = await countOf(o.kind);
        if (n >= ACTIVITY_CAPS.itemsPerKind) {
          dropped += 1;
          capReached = true;
          return;
        }
        counts.set(o.kind, n + 1);
      }
      await tx.insert(runActivity).values({
        orgId: ctx.orgId,
        projectId: ctx.projectId,
        runId: ctx.runId,
        kind: o.kind,
        itemId: o.id,
        text: o.text !== undefined ? clean(o.text) : '',
        status: o.status,
        source: o.source ?? DEFAULT_SOURCE[o.kind],
        srcSeq: o.seq,
        startedAt: new Date(o.startedAt ?? at),
        endedAt: terminal ? new Date(o.endedAt ?? at) : null,
        rev,
        updatedAt: at,
      });
      written += 1;
    };

    for (const o of line.ops) await applyOp(o);

    const bump = written > 0 || capsChanged || (capReached && !state.capReached);
    if (bump || dropped > 0) {
      await tx
        .update(runActivityState)
        .set({
          capabilities: caps,
          capReached,
          dropped: sql`${runActivityState.dropped} + ${dropped}`,
          ...(bump ? { rev } : {}),
        })
        .where(eq(runActivityState.runId, ctx.runId));
    }
    if (bump) {
      await deps.notify(tx, { orgId: ctx.orgId, runId: ctx.runId, seq: await currentSeq(tx, ctx.runId) });
    }
  };

  return {
    async apply(ctx, line) {
      for (let attempt = 1; attempt <= STORE_ATTEMPTS; attempt += 1) {
        try {
          await withOrg(deps.db, ctx.orgId, (tx) => applyTx(tx, ctx, line));
          return;
        } catch {
          // Retry; the error is dropped on purpose (it may quote item text).
        }
      }
      deps.warn('activity line not stored', { orgId: ctx.orgId, runId: ctx.runId });
    },

    async dropped(ctx) {
      deps.warn('activity line dropped', { orgId: ctx.orgId, runId: ctx.runId });
      try {
        await withOrg(deps.db, ctx.orgId, async (tx) => {
          await ensureState(tx, ctx);
          await tx
            .update(runActivityState)
            .set({ dropped: sql`${runActivityState.dropped} + 1` })
            .where(eq(runActivityState.runId, ctx.runId));
        });
      } catch {
        deps.warn('activity drop not counted', { orgId: ctx.orgId, runId: ctx.runId });
      }
    },
  };
}
