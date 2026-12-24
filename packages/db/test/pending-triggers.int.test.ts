import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, pendingTriggers, runCommentClaims, withOrg, type Db } from '../src';
import { startPg, type TestPg } from './helpers/pg';
import { ORG_A, seedOrg, type SeededOrg } from './helpers/seed';

let pgx: TestPg;
let db: Db;
let a: SeededOrg;

const failure = (promise: Promise<unknown>): Promise<{ code?: string; constraint?: string } | undefined> =>
  promise.then(
    () => undefined,
    (e: { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } }) => e.cause ?? e,
  );

const holdUntil = () => new Date(Date.now() + 600_000);

let n = 0;
const base = (over: Partial<typeof pendingTriggers.$inferInsert> = {}): typeof pendingTriggers.$inferInsert => ({
  orgId: ORG_A,
  projectId: a.projectId,
  commentId: `c-${++n}`,
  side: 'code',
  ticketRef: '#1',
  ticketKind: 'issue',
  command: '/fix',
  args: null,
  author: 'bot',
  authorExternalId: '42',
  commentCreatedAt: '2026-12-21T00:00:00Z',
  channel: 'webhook',
  status: 'waiting',
  holdUntil: holdUntil(),
  ...over,
});

const insertTrigger = (over: Partial<typeof pendingTriggers.$inferInsert> = {}) =>
  withOrg(db, ORG_A, (tx) => tx.insert(pendingTriggers).values(base(over)).returning());

beforeAll(async () => {
  pgx = await startPg();
  db = createDb(pgx.appUrl);
  a = await seedOrg(pgx.ownerUrl, ORG_A, { externalId: 'acct-1', repoPath: 'dev/demo' });
}, 180_000);

afterAll(async () => {
  await db?.close();
  await pgx?.stop();
});

describe('pending_triggers and run_comment_claims constraints', () => {
  it('rejects a bad side, ticket_kind, channel, status or reason, a reason without refused, refused without a reason, waiting without hold_until, and a comment_id of 0 or 65 characters', async () => {
    const bad: [string, Partial<typeof pendingTriggers.$inferInsert>, string][] = [
      ['side', { side: 'both' }, 'pending_triggers_side_check'],
      ['ticket_kind', { ticketKind: 'epic' }, 'pending_triggers_ticket_kind_check'],
      ['channel', { channel: 'queue' }, 'pending_triggers_channel_check'],
      ['status', { status: 'done' }, 'pending_triggers_status_check'],
      ['reason', { status: 'refused', reason: 'nope' }, 'pending_triggers_reason_check'],
      ['reason without refused', { reason: 'ignored_owner_unlinked' }, 'pending_triggers_reason_status_check'],
      ['refused without reason', { status: 'refused', reason: null }, 'pending_triggers_reason_status_check'],
      ['waiting without hold_until', { holdUntil: null }, 'pending_triggers_waiting_hold_check'],
      ['empty comment_id', { commentId: '' }, 'pending_triggers_comment_id_check'],
      ['65 character comment_id', { commentId: 'x'.repeat(65) }, 'pending_triggers_comment_id_check'],
    ];
    for (const [label, over, constraint] of bad) {
      const err = await failure(insertTrigger(over));
      expect(err?.code, label).toBe('23514');
      expect(err?.constraint, label).toBe(constraint);
    }
    const claim = (commentId: string) =>
      withOrg(db, ORG_A, (tx) =>
        tx.insert(runCommentClaims).values({ orgId: ORG_A, projectId: a.projectId, runId: a.runId, commentId }),
      );
    for (const commentId of ['', 'x'.repeat(65)]) {
      const err = await failure(claim(commentId));
      expect(err?.constraint, commentId.length.toString()).toBe('run_comment_claims_comment_id_check');
    }
    await insertTrigger({
      commentId: 'x'.repeat(64),
      status: 'refused',
      reason: 'ignored_owner_not_permitted',
      holdUntil: null,
    });
    await claim('x'.repeat(64));
  });

  it('command_digests is null or 1 to 16 values of 64 lower-case hex characters', async () => {
    const hex = (c: string) => c.repeat(64);
    let i = 0;
    const claim = (commandDigests: (string | null)[] | null) =>
      withOrg(db, ORG_A, (tx) =>
        tx
          .insert(runCommentClaims)
          .values({ orgId: ORG_A, projectId: a.projectId, runId: a.runId, commentId: `digest-${++i}`, commandDigests }),
      );
    const bad: [string, (string | null)[], string][] = [
      ['an empty array', [], 'run_comment_claims_command_digests_size_check'],
      ['17 values', Array.from({ length: 17 }, () => hex('a')), 'run_comment_claims_command_digests_size_check'],
      ['a short value', [hex('a').slice(1)], 'run_comment_claims_command_digests_value_check'],
      ['a long value', [hex('a') + 'a'], 'run_comment_claims_command_digests_value_check'],
      ['a non-hex value', [hex('z')], 'run_comment_claims_command_digests_value_check'],
      ['an upper-case value', [hex('A')], 'run_comment_claims_command_digests_value_check'],
      ['a null value', [hex('a'), null], 'run_comment_claims_command_digests_value_check'],
    ];
    for (const [label, value, constraint] of bad) {
      const err = await failure(claim(value));
      expect(err?.code, label).toBe('23514');
      expect(err?.constraint, label).toBe(constraint);
    }
    await claim(null);
    await claim([hex('a')]);
    await claim(Array.from({ length: 16 }, (_, n) => n.toString(16).repeat(64)));
  });

  it('accepts a null author_external_id and ticket_kind and stores a non-ISO comment_created_at as-is', async () => {
    const [row] = await insertTrigger({
      authorExternalId: null,
      ticketKind: null,
      commentCreatedAt: 'yesterday, about noon',
    });
    expect(row?.authorExternalId).toBeNull();
    expect(row?.ticketKind).toBeNull();
    const [back] = await withOrg(db, ORG_A, (tx) =>
      tx
        .select()
        .from(pendingTriggers)
        .where(eq(pendingTriggers.id, row?.id ?? '')),
    );
    expect(back?.commentCreatedAt).toBe('yesterday, about noon');
  });

  it('rejects a second pending trigger for the same project and comment', async () => {
    await insertTrigger({ commentId: 'dup' });
    const err = await failure(insertTrigger({ commentId: 'dup' }));
    expect(err?.code).toBe('23505');
    expect(err?.constraint).toBe('pending_triggers_project_comment_key');
  });

  it('a claim inserted twice with on conflict do nothing is one row', async () => {
    const claim = () =>
      withOrg(db, ORG_A, (tx) =>
        tx
          .insert(runCommentClaims)
          .values({ orgId: ORG_A, projectId: a.projectId, runId: a.runId, commentId: 'claimed-twice' })
          .onConflictDoNothing(),
      );
    await claim();
    await claim();
    const rows = await withOrg(db, ORG_A, (tx) =>
      tx.execute(sql`select 1 from run_comment_claims where run_id = ${a.runId} and comment_id = 'claimed-twice'`),
    );
    expect(rows.rows).toHaveLength(1);
    const dup = await failure(
      withOrg(db, ORG_A, (tx) =>
        tx
          .insert(runCommentClaims)
          .values({ orgId: ORG_A, projectId: a.projectId, runId: a.runId, commentId: 'claimed-twice' }),
      ),
    );
    expect(dup?.constraint).toBe('run_comment_claims_run_comment_key');
  });
});
