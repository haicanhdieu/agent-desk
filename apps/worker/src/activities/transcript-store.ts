import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  TRANSCRIPT_ENTRY_CAP,
  TRANSCRIPT_LIMIT_NOTICE,
  type TranscriptKind,
  type TranscriptWireEntry,
} from '@agentdesk/contracts';
import { redact, unfinishedTokenStart } from '@agentdesk/core';
import { runs, runTranscriptEntries, withOrg, type Db, type Tx } from '@agentdesk/db';
import { appendSeqEvent } from './follow-core';

/** `source_id` of the single "limit reached" notice of a run. */
export const TRANSCRIPT_LIMIT_SOURCE_ID = 'agentdesk:limit';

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

/**
 * Removes the end of a text the adapter may have cut when that end could be the start of a secret: a prefix of a known
 * secret (even one char: the entry is already marked cut), or an unfinished token pattern (a secret straddling the cut
 * cannot match a redaction pattern). Any other text, including one long unbroken token, stays whole.
 */
export function dropSecretTail(text: string, secrets: string[]): string {
  const start = Math.min(secretFragmentStart(text, secrets), unfinishedTokenStart(text));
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

export async function countTranscriptEntries(tx: Tx, runId: string): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(runTranscriptEntries)
    .where(eq(runTranscriptEntries.runId, runId));
  return row?.n ?? 0;
}

/** Rows per transaction: bounds the statement size (parameter limit) and how long the run row stays locked. */
export const TRANSCRIPT_BATCH_ROWS = 500;
/** A buffered entry waits at most this long for the next log line before it is stored on its own. */
const TRANSCRIPT_FLUSH_DELAY_MS = 250;

/**
 * One per follower attempt. Entries are buffered (`buffer`) and stored in batches (`flush`, or `store` for both): one
 * transaction per batch, not per entry, so a pod that sends a large transcript at once (a long first turn, a resumed
 * session) is stored in seconds and a Stop is not stuck behind a backlog of single-row transactions. It counts the
 * run's stored rows once on first use (earlier pods' rows count), enforces the per-run cap with one limit notice, and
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
  let stored: number | undefined;
  let capped = false;
  let failed = 0;
  let queue: { row: TranscriptRow; kind: TranscriptKind }[] = [];
  let chain: Promise<void> = Promise.resolve();
  let inFlight = 0;
  let timer: NodeJS.Timeout | undefined;

  const storeBatch = async (batch: { row: TranscriptRow }[]): Promise<void> => {
    const result = await withOrg(deps.db, deps.orgId, async (tx) => {
      const count = stored ?? (await countTranscriptEntries(tx, deps.runId));
      const locked = await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, deps.runId)).for('update');
      if (locked.length === 0) return { count, capped: false };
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
      let total = count;
      let hitCap = false;
      for (const { row } of batch) {
        // A resumed pod re-sends entries that are already stored: nothing was dropped, so no notice.
        if (known.has(row.sourceId)) continue;
        if (total >= TRANSCRIPT_ENTRY_CAP) {
          hitCap = true;
          break;
        }
        known.add(row.sourceId);
        accepted.push(row);
        total += 1;
      }
      if (hitCap) {
        // Idempotent on its source id: an earlier pod may already have stored it.
        accepted.push({
          sourceId: TRANSCRIPT_LIMIT_SOURCE_ID,
          at: deps.now(),
          kind: 'notice',
          tool: null,
          text: TRANSCRIPT_LIMIT_NOTICE,
          truncated: false,
        });
      }
      if (accepted.length === 0) return { count, capped: false };
      const [max] = await tx
        .select({ seq: sql<number>`coalesce(max(${runTranscriptEntries.seq}), 0)::int` })
        .from(runTranscriptEntries)
        .where(eq(runTranscriptEntries.runId, deps.runId));
      const first = (max?.seq ?? 0) + 1;
      const done = await tx
        .insert(runTranscriptEntries)
        .values(accepted.map((row, i) => ({ orgId: deps.orgId, runId: deps.runId, seq: first + i, ...row })))
        .onConflictDoNothing()
        .returning({ sourceId: runTranscriptEntries.sourceId });
      const regular = done.filter((d) => d.sourceId !== TRANSCRIPT_LIMIT_SOURCE_ID).length;
      return { count: count + regular, capped: hitCap };
    });
    stored = result.count;
    if (result.capped) capped = true;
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
      if (capped) break;
      if (batch.length > 1 && (await tryBatch([one]))) continue;
      failed += 1;
      deps.warn('transcript entry not stored', { kind: one.kind, failed });
    }
  };

  const drain = async (): Promise<void> => {
    while (queue.length > 0 && !capped) {
      const batch = queue.slice(0, TRANSCRIPT_BATCH_ROWS);
      queue = queue.slice(batch.length);
      inFlight = batch.length;
      try {
        await storeIsolated(batch);
      } finally {
        inFlight = 0;
      }
    }
    if (capped) queue = [];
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
    if (capped) return;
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
