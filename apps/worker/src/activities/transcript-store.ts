import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  TRANSCRIPT_ENTRY_CAP,
  TRANSCRIPT_LIMIT_NOTICE,
  TRANSCRIPT_SUBAGENT_LIMIT_NOTICE,
  type TranscriptFormat,
  type TranscriptKind,
  type TranscriptWireEntry,
} from '@agentdesk/contracts';
import { redact, unfinishedTokenStart } from '@agentdesk/core';
import { runs, runTranscriptEntries, withOrg, type Db, type Tx } from '@agentdesk/db';
import { appendSeqEvent } from './follow-core';

/** `source_id` of the single "limit reached" notice of a run. */
export const TRANSCRIPT_LIMIT_SOURCE_ID = 'agentdesk:limit';
/** The same for subagent entries, which have a cap of their own. */
export const TRANSCRIPT_SUBAGENT_LIMIT_SOURCE_ID = 'agentdesk:limit:subagents';

const AT_MAX_AGE_MS = 31 * 24 * 60 * 60 * 1000;
const AT_MAX_AHEAD_MS = 5 * 60 * 1000;
const INSERT_ATTEMPTS = 3;

export interface TranscriptRow {
  sourceId: string;
  at: Date;
  kind: TranscriptKind;
  tool: string | null;
  text: string;
  truncated: boolean;
  callId: string | null;
  parentCallId: string | null;
  failed: boolean;
  format: TranscriptFormat | null;
  moreLines: number | null;
  note: string | null;
}

/** Start index of the longest tail of `text` that is a prefix of one of the known `secrets`, else the length. */
function secretFragmentStart(text: string, secrets: string[]): number {
  let start = text.length;
  for (const secret of secrets) {
    for (let k = Math.min(secret.length, text.length); k >= 1; k -= 1) {
      if (text.endsWith(secret.slice(0, k))) {
        start = Math.min(start, text.length - k);
        break;
      }
    }
  }
  return start;
}

/** The first line of a private key whose end is missing: `redact` only masks a whole block. */
const OPEN_PRIVATE_KEY = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/;

/**
 * Removes the end of a text the adapter may have cut when that end could be the start of a secret: a prefix of a known
 * secret (even one char: the entry is already marked cut), an unfinished token pattern (a secret straddling the cut
 * cannot match a redaction pattern) or a private key without its last line. Any other text, including one long unbroken
 * token, stays whole.
 */
export function dropSecretTail(text: string, secrets: string[]): string {
  const key = text.search(OPEN_PRIVATE_KEY);
  const start = Math.min(secretFragmentStart(text, secrets), unfinishedTokenStart(text), key < 0 ? text.length : key);
  return start === text.length ? text : text.slice(0, start).trimEnd();
}

/**
 * Redacts, then (when the adapter may have cut the text) drops a trailing fragment that starts a secret, and replaces
 * NUL, which Postgres text rejects.
 */
function safeText(entry: TranscriptWireEntry, secrets: string[]): { text: string; cut: boolean } {
  let text = redact(entry.text, secrets);
  const maybeCut = entry.truncated === true;
  if (maybeCut) text = dropSecretTail(text, secrets);
  return { text: text.replaceAll('\u0000', '\uFFFD'), cut: maybeCut };
}

/**
 * Wire entry to row. The text is redacted with the run's secrets first (a tool step summary can hold one). `at` is the
 * adapter's time when plausible (now minus 31 days up to now plus 5 minutes), else `now`.
 */
export function toTranscriptRow(entry: TranscriptWireEntry, secrets: string[], now: Date): TranscriptRow {
  const parsed = entry.at === undefined ? Number.NaN : Date.parse(entry.at);
  const plausible =
    !Number.isNaN(parsed) && parsed >= now.getTime() - AT_MAX_AGE_MS && parsed <= now.getTime() + AT_MAX_AHEAD_MS;
  const { text, cut } = safeText(entry, secrets);
  return {
    sourceId: entry.id,
    at: plausible ? new Date(parsed) : now,
    kind: entry.kind,
    tool: entry.tool ?? null,
    text,
    truncated: entry.truncated === true || cut,
    callId: entry.call ?? null,
    parentCallId: entry.parent ?? null,
    failed: entry.failed === true,
    format: entry.format ?? null,
    moreLines: entry.moreLines ?? null,
    note: entry.note === undefined ? null : redact(entry.note, secrets).replaceAll('\u0000', '\uFFFD'),
  };
}

/**
 * Inserts with the next per-run seq (the run row lock serialises appenders), ignoring a repeated `(run_id, source_id)`.
 * True when a row was inserted. Must run inside `withOrg`.
 */
export async function insertTranscriptEntry(
  tx: Tx,
  orgId: string,
  runId: string,
  row: TranscriptRow,
): Promise<boolean> {
  let inserted = false;
  await appendSeqEvent(tx, {
    lockOwner: async (t) =>
      (await t.select({ id: runs.id }).from(runs).where(eq(runs.id, runId)).for('update')).length > 0,
    maxSeq: async (t) => {
      const [max] = await t
        .select({ seq: sql<number>`coalesce(max(${runTranscriptEntries.seq}), 0)::int` })
        .from(runTranscriptEntries)
        .where(eq(runTranscriptEntries.runId, runId));
      return max?.seq ?? 0;
    },
    insert: async (t, seq) => {
      const done = await t
        .insert(runTranscriptEntries)
        .values({ orgId, runId, seq, ...row })
        .onConflictDoNothing()
        .returning({ seq: runTranscriptEntries.seq });
      inserted = done.length > 0;
    },
  });
  return inserted;
}

/** Stored entries of a run: the main thread and the subagents' threads, each counted against its own cap. */
export interface TranscriptCounts {
  main: number;
  subagents: number;
}

export async function countTranscriptEntries(tx: Tx, runId: string): Promise<TranscriptCounts> {
  const [row] = await tx
    .select({
      total: sql<number>`count(*)::int`,
      subagents: sql<number>`count(${runTranscriptEntries.parentCallId})::int`,
    })
    .from(runTranscriptEntries)
    .where(eq(runTranscriptEntries.runId, runId));
  return { main: (row?.total ?? 0) - (row?.subagents ?? 0), subagents: row?.subagents ?? 0 };
}

const threadOf = (row: { parentCallId: string | null }): keyof TranscriptCounts =>
  row.parentCallId === null ? 'main' : 'subagents';

const LIMIT_NOTICES: Record<keyof TranscriptCounts, { sourceId: string; text: string }> = {
  main: { sourceId: TRANSCRIPT_LIMIT_SOURCE_ID, text: TRANSCRIPT_LIMIT_NOTICE },
  subagents: { sourceId: TRANSCRIPT_SUBAGENT_LIMIT_SOURCE_ID, text: TRANSCRIPT_SUBAGENT_LIMIT_NOTICE },
};

/** Rows per transaction: bounds the statement size (parameter limit) and how long the run row stays locked. */
export const TRANSCRIPT_BATCH_ROWS = 500;
/** A buffered entry waits at most this long for the next log line before it is stored on its own. */
const TRANSCRIPT_FLUSH_DELAY_MS = 250;

/**
 * One per follower attempt. Entries are buffered (`buffer`) and stored in batches (`flush`, or `store` for both): one
 * transaction per batch, not per entry, so a pod that sends a large transcript at once (a long first turn, a resumed
 * session) is stored in seconds and a Stop is not stuck behind a backlog of single-row transactions. It counts the
 * run's stored rows once on first use (earlier pods' rows count), enforces the per-run cap of the main thread and that of
 * the subagents' threads with one limit notice each, and
 * retries a failing batch (then its entries one by one); an entry that still fails is logged by kind and count only
 * (never its text) and the follower carries on. `flush` never throws.
 */
export function createTranscriptSink(deps: {
  db: Db;
  orgId: string;
  runId: string;
  now(): Date;
  warn(msg: string, fields: Record<string, unknown>): void;
  /** Default: `TRANSCRIPT_FLUSH_DELAY_MS`. */
  flushDelayMs?: number;
}): {
  buffer(entry: TranscriptWireEntry, secrets: string[]): Promise<void>;
  flush(): Promise<void>;
  store(entry: TranscriptWireEntry, secrets: string[]): Promise<void>;
  /** Entries buffered and not yet stored. */
  readonly pending: number;
} {
  let stored: TranscriptCounts | undefined;
  const capped: Record<keyof TranscriptCounts, boolean> = { main: false, subagents: false };
  let failed = 0;
  let queue: { row: TranscriptRow; kind: TranscriptKind }[] = [];
  let chain: Promise<void> = Promise.resolve();
  let inFlight = 0;
  let timer: NodeJS.Timeout | undefined;

  const storeBatch = async (batch: { row: TranscriptRow }[]): Promise<void> => {
    const result = await withOrg(deps.db, deps.orgId, async (tx) => {
      const total = { ...(stored ?? (await countTranscriptEntries(tx, deps.runId))) };
      const locked = await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, deps.runId)).for('update');
      const hitCap = new Set<keyof TranscriptCounts>();
      if (locked.length === 0) return { total, hitCap };
      const ids = [...new Set(batch.map((b) => b.row.sourceId))];
      const known = new Set(
        (
          await tx
            .select({ sourceId: runTranscriptEntries.sourceId })
            .from(runTranscriptEntries)
            .where(and(eq(runTranscriptEntries.runId, deps.runId), inArray(runTranscriptEntries.sourceId, ids)))
        ).map((r) => r.sourceId),
      );
      const accepted: TranscriptRow[] = [];
      for (const { row } of batch) {
        // A resumed pod re-sends entries that are already stored: nothing was dropped, so no notice.
        if (known.has(row.sourceId)) continue;
        const thread = threadOf(row);
        if (total[thread] >= TRANSCRIPT_ENTRY_CAP) {
          hitCap.add(thread);
          continue;
        }
        known.add(row.sourceId);
        accepted.push(row);
        total[thread] += 1;
      }
      for (const thread of hitCap) {
        // Idempotent on its source id: an earlier pod may already have stored it. Always in the main thread, where it is seen.
        accepted.push({
          ...LIMIT_NOTICES[thread],
          at: deps.now(),
          kind: 'notice',
          tool: null,
          truncated: false,
          callId: null,
          parentCallId: null,
          failed: false,
          format: null,
          moreLines: null,
          note: null,
        });
      }
      if (accepted.length === 0) return { total, hitCap };
      const [max] = await tx
        .select({ seq: sql<number>`coalesce(max(${runTranscriptEntries.seq}), 0)::int` })
        .from(runTranscriptEntries)
        .where(eq(runTranscriptEntries.runId, deps.runId));
      const first = (max?.seq ?? 0) + 1;
      await tx
        .insert(runTranscriptEntries)
        .values(accepted.map((row, i) => ({ orgId: deps.orgId, runId: deps.runId, seq: first + i, ...row })))
        .onConflictDoNothing();
      return { total, hitCap };
    });
    stored = result.total;
    for (const thread of result.hitCap) capped[thread] = true;
  };

  /** One batch with retries; true when it was stored. The error is dropped on purpose, it can carry entry text. */
  const tryBatch = async (batch: { row: TranscriptRow }[]): Promise<boolean> => {
    for (let attempt = 1; attempt <= INSERT_ATTEMPTS; attempt += 1) {
      try {
        await storeBatch(batch);
        return true;
      } catch {
        // Retry.
      }
    }
    return false;
  };

  const storeIsolated = async (batch: { row: TranscriptRow; kind: TranscriptKind }[]): Promise<void> => {
    if (await tryBatch(batch)) return;
    // Isolate the entry that cannot be stored: the others still are (a lone entry already had its attempts).
    for (const one of batch) {
      if (capped[threadOf(one.row)]) continue;
      if (batch.length > 1 && (await tryBatch([one]))) continue;
      failed += 1;
      deps.warn('transcript entry not stored', { kind: one.kind, failed });
    }
  };

  const drain = async (): Promise<void> => {
    while (queue.length > 0) {
      const batch = queue.slice(0, TRANSCRIPT_BATCH_ROWS);
      queue = queue.slice(batch.length);
      inFlight = batch.length;
      try {
        await storeIsolated(batch);
      } finally {
        inFlight = 0;
      }
      queue = queue.filter((q) => !capped[threadOf(q.row)]);
    }
  };

  const flush = (): Promise<void> => {
    if (queue.length === 0 && inFlight === 0) return chain;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    chain = chain.then(drain, drain);
    return chain;
  };

  const buffer = async (entry: TranscriptWireEntry, secrets: string[]): Promise<void> => {
    if (capped[entry.parent === undefined ? 'main' : 'subagents']) return;
    try {
      queue.push({ row: toTranscriptRow(entry, secrets, deps.now()), kind: entry.kind });
    } catch {
      // An entry that cannot be made into a row is dropped and counted; the error can carry entry text.
      failed += 1;
      deps.warn('transcript entry not stored', { kind: entry.kind, failed });
      return;
    }
    if (queue.length >= TRANSCRIPT_BATCH_ROWS) {
      await flush();
    } else if (timer === undefined) {
      timer = setTimeout(() => {
        timer = undefined;
        void flush().catch(() => undefined);
      }, deps.flushDelayMs ?? TRANSCRIPT_FLUSH_DELAY_MS);
      timer.unref();
    }
  };

  return {
    buffer,
    flush,
    async store(entry, secrets) {
      await buffer(entry, secrets);
      await flush();
    },
    get pending() {
      return queue.length + inFlight;
    },
  };
}
