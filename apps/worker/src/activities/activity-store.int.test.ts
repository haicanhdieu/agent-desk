import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { redact } from '@agentdesk/core';
import type { ActivityOp, ActivityWireLine } from '@agentdesk/contracts';
import { createDb, withOrg, runActivity, runActivityState, type Db } from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import { createActivitySink } from './activity-store';

const ORG = '55555555-5555-4555-8555-555555555555';
const SECRET = 'sk-live-very-secret-value';
const T0 = new Date('2026-12-17T10:00:00.000Z');
let pgx: TestPg;
let db: Db;
let projectId: string;
const clock = T0;
const notified: { orgId: string; runId: string; seq: number }[] = [];
const warnings: { msg: string; fields: Record<string, unknown> }[] = [];

const sink = () =>
  createActivitySink({
    db,
    redact: (text) => redact(text, [SECRET]),
    secrets: () => [SECRET],
    notify: async (_tx, msg) => {
      notified.push(msg);
    },
    now: () => clock,
    warn: (msg, fields) => warnings.push({ msg, fields }),
  });

async function seedRun(): Promise<{ orgId: string; projectId: string; runId: string }> {
  const c = new pg.Client({ connectionString: pgx.ownerUrl });
  await c.connect();
  try {
    await c.query('begin');
    await c.query(`select set_config('app.org_id', $1, true)`, [ORG]);
    const r = await c.query<{ id: string }>(
      `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source)
       values ($1, $2, '/fix', 'fix', '#1', 'issue', 'main', 'manual') returning id`,
      [ORG, projectId],
    );
    await c.query('commit');
    const runId = r.rows[0]?.id;
    if (!runId) throw new Error('seed failed');
    return { orgId: ORG, projectId, runId };
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  pgx = await startPg();
  db = createDb(pgx.appUrl);
  const c = new pg.Client({ connectionString: pgx.ownerUrl });
  await c.connect();
  await c.query('begin');
  await c.query(`select set_config('app.org_id', $1, true)`, [ORG]);
  const proj = await c.query<{ id: string }>(
    `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
     values ($1, 'demo', '', null, null) returning id`,
    [ORG],
  );
  await c.query('commit');
  await c.end();
  projectId = proj.rows[0]?.id ?? '';
}, 180_000);

afterAll(async () => {
  await db?.close();
  await pgx?.stop();
});

const op = (o: Partial<ActivityOp> & Pick<ActivityOp, 'kind' | 'id' | 'seq'>): ActivityOp => ({
  status: 'running',
  ...o,
});
const wire = (ops: ActivityOp[], caps?: ActivityWireLine['caps']): ActivityWireLine => ({
  v: 1,
  ...(caps ? { caps } : {}),
  ops,
});
const reported = { tasks: 'reported', subagents: 'reported', background: 'reported' } as const;

const rowsOf = (runId: string) =>
  withOrg(db, ORG, (tx) =>
    tx.select().from(runActivity).where(eq(runActivity.runId, runId)).orderBy(runActivity.itemId),
  );
const stateOf = async (runId: string) => {
  const [s] = await withOrg(db, ORG, (tx) =>
    tx.select().from(runActivityState).where(eq(runActivityState.runId, runId)),
  );
  return s;
};

describe('activity sink', () => {
  it('stores each item once for a replayed line and ignores an older seq', async () => {
    const ctx = await seedRun();
    const s = sink();
    const first = wire([op({ kind: 'task', id: 't1', seq: 5, text: 'Write tests' })], reported);
    await s.apply(ctx, first);
    await s.apply(ctx, first);
    await s.apply(ctx, wire([op({ kind: 'task', id: 't1', seq: 3, text: 'Older text', status: 'completed' })]));
    const rows = await rowsOf(ctx.runId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ itemId: 't1', text: 'Write tests', status: 'running', srcSeq: 5 });
    await s.apply(ctx, wire([op({ kind: 'task', id: 't1', seq: 6, status: 'completed' })]));
    const [after] = await rowsOf(ctx.runId);
    expect(after).toMatchObject({ text: 'Write tests', status: 'completed', srcSeq: 6 });
    expect(after?.endedAt?.toISOString()).toBe(T0.toISOString());
  });

  it('drops item 101 of a kind, sets capReached and counts the drop', async () => {
    const ctx = await seedRun();
    const s = sink();
    for (let chunk = 0; chunk < 6; chunk += 1) {
      const ops = Array.from({ length: chunk === 5 ? 1 : 20 }, (_, i) =>
        op({ kind: 'task', id: `t${chunk * 20 + i}`, seq: chunk * 20 + i + 1, text: 'x' }),
      );
      await s.apply(ctx, wire(ops, reported));
    }
    expect(await rowsOf(ctx.runId)).toHaveLength(100);
    const state = await stateOf(ctx.runId);
    expect(state).toMatchObject({ capReached: true, dropped: 1 });
    // focus and action sit outside the cap, and an existing item still updates.
    await s.apply(
      ctx,
      wire([
        op({ kind: 'focus', id: 'current', seq: 1, source: 'declared', text: 'Goal' }),
        op({ kind: 'task', id: 't0', seq: 500, status: 'completed' }),
      ]),
    );
    const rows = await rowsOf(ctx.runId);
    expect(rows).toHaveLength(101);
    expect(rows.find((r) => r.itemId === 't0')?.status).toBe('completed');
  });

  it('redacts secrets, strips NUL and control characters and cuts text at 200 characters', async () => {
    const ctx = await seedRun();
    const s = sink();
    await s.apply(
      ctx,
      wire(
        [
          op({ kind: 'task', id: 'a', seq: 1, text: `use ${SECRET} now` }),
          op({ kind: 'task', id: 'b', seq: 2, text: 'ab\u0000c\u0007d' }),
          op({ kind: 'task', id: 'c', seq: 3, text: 'z'.repeat(300) }),
        ],
        reported,
      ),
    );
    const byId = Object.fromEntries((await rowsOf(ctx.runId)).map((r) => [r.itemId, r.text]));
    expect(byId['a']).toBe('use *** now');
    expect(byId['b']).toBe('abcd');
    expect(byId['c']).toBe('z'.repeat(200));
  });

  it('drops a secret fragment left at the runner cut mark, and keeps text that ends in the mark without one', async () => {
    const ctx = await seedRun();
    const s = sink();
    await s.apply(
      ctx,
      wire(
        [
          op({ kind: 'task', id: 'a', seq: 1, text: `use ${SECRET.slice(0, 10)}…` }),
          op({ kind: 'task', id: 'b', seq: 2, text: `use ghs_AB…` }),
          op({ kind: 'task', id: 'c', seq: 3, text: 'plain text…' }),
        ],
        reported,
      ),
    );
    const byId = Object.fromEntries((await rowsOf(ctx.runId)).map((r) => [r.itemId, r.text]));
    expect(byId['a']).toBe('use…');
    expect(byId['b']).toBe('use…');
    expect(byId['c']).toBe('plain text…');
  });

  it('stores one focus and one action row per run: any id but current is dropped', async () => {
    const ctx = await seedRun();
    const s = sink();
    await s.apply(
      ctx,
      wire([
        op({ kind: 'focus', id: 'current', seq: 1, text: 'Goal' }),
        op({ kind: 'focus', id: 'other', seq: 2, text: 'Bad' }),
        op({ kind: 'action', id: 'x1', seq: 3, text: 'Bad' }),
        op({ kind: 'action', id: 'x2', seq: 4, text: 'Bad' }),
      ]),
    );
    const rows = await rowsOf(ctx.runId);
    expect(rows.map((r) => `${r.kind}:${r.itemId}`)).toEqual(['focus:current']);
    expect((await stateOf(ctx.runId))?.dropped).toBe(3);
  });

  it('reopens focus and action after a pause on a newer seq, and ignores a replayed one', async () => {
    const ctx = await seedRun();
    const s = sink();
    await s.apply(
      ctx,
      wire([
        op({ kind: 'focus', id: 'current', seq: 50, text: 'Old goal' }),
        op({ kind: 'action', id: 'current', seq: 51, text: 'Old action' }),
      ]),
    );
    await withOrg(db, ORG, (tx) =>
      tx.update(runActivity).set({ status: 'cancelled', endedAt: T0 }).where(eq(runActivity.runId, ctx.runId)),
    );
    // A replayed line (seq not newer) leaves the closed rows closed.
    await s.apply(
      ctx,
      wire([
        op({ kind: 'focus', id: 'current', seq: 50, text: 'Replayed goal' }),
        op({ kind: 'action', id: 'current', seq: 51, text: 'Replayed action' }),
      ]),
    );
    const replayed = Object.fromEntries((await rowsOf(ctx.runId)).map((r) => [r.kind, r]));
    expect(replayed['focus']).toMatchObject({ status: 'cancelled', text: 'Old goal', srcSeq: 50 });
    expect(replayed['action']).toMatchObject({ status: 'cancelled', text: 'Old action', srcSeq: 51 });
    // The seq continues after a resume, so the next line is newer and reopens them.
    await s.apply(
      ctx,
      wire([
        op({ kind: 'focus', id: 'current', seq: 52, text: 'New goal' }),
        op({ kind: 'action', id: 'current', seq: 53, text: 'New action' }),
      ]),
    );
    const byKind = Object.fromEntries((await rowsOf(ctx.runId)).map((r) => [r.kind, r]));
    expect(byKind['focus']).toMatchObject({ status: 'running', text: 'New goal', srcSeq: 52, endedAt: null });
    expect(byKind['action']).toMatchObject({ status: 'running', text: 'New action', srcSeq: 53, endedAt: null });
  });

  it('redacts a secret that has a NUL or a control character inside it', async () => {
    const ctx = await seedRun();
    const s = sink();
    const split = `${SECRET.slice(0, 8)}\u0000${SECRET.slice(8, 14)}\u0007${SECRET.slice(14)}`;
    await s.apply(ctx, wire([op({ kind: 'task', id: 'a', seq: 1, text: `use ${split} now` })], reported));
    const [row] = await rowsOf(ctx.runId);
    expect(row?.text).toBe('use *** now');
    expect(row?.text).not.toContain(SECRET);
    expect(row?.text).not.toContain('\u0000');
  });

  it('redacts a secret that has a tab inside it', async () => {
    const ctx = await seedRun();
    const tabSecret = `${SECRET.slice(0, 8)}\t${SECRET.slice(8)}`;
    const s = createActivitySink({
      db,
      redact: (text) => redact(text, [tabSecret]),
      notify: async (_tx, msg) => {
        notified.push(msg);
      },
      now: () => clock,
      warn: (msg, fields) => warnings.push({ msg, fields }),
    });
    await s.apply(ctx, wire([op({ kind: 'task', id: 'a', seq: 1, text: `use ${tabSecret} now` })], reported));
    const [row] = await rowsOf(ctx.runId);
    expect(row?.text).toBe('use *** now');
    expect(row?.text).not.toContain(SECRET.slice(8));
  });

  it('stores markup verbatim as plain text', async () => {
    const ctx = await seedRun();
    await sink().apply(
      ctx,
      wire([op({ kind: 'subagent', id: 's', seq: 1, text: '<script>alert(1)</script>' })], reported),
    );
    expect((await rowsOf(ctx.runId))[0]?.text).toBe('<script>alert(1)</script>');
  });

  it('drops ops of an unsupported kind and keeps focus (Codex-like run)', async () => {
    const ctx = await seedRun();
    const s = sink();
    await s.apply(
      ctx,
      wire(
        [
          op({ kind: 'task', id: 'plan1', seq: 1, text: 'A plan step' }),
          op({ kind: 'background', id: 'job', seq: 2, text: 'A job' }),
          op({ kind: 'subagent', id: 'sub1', seq: 3, text: 'Subagent 1' }),
          op({ kind: 'focus', id: 'current', seq: 4, source: 'declared', text: 'Ship the fix' }),
          op({ kind: 'action', id: 'current', seq: 5, source: 'observed', text: 'Ran a command' }),
        ],
        { tasks: 'unsupported', subagents: 'reported', background: 'unsupported' },
      ),
    );
    const rows = await rowsOf(ctx.runId);
    expect(rows.map((r) => `${r.kind}:${r.itemId}`).sort()).toEqual([
      'action:current',
      'focus:current',
      'subagent:sub1',
    ]);
    expect(rows.find((r) => r.kind === 'focus')).toMatchObject({ source: 'declared', text: 'Ship the fix' });
    const state = await stateOf(ctx.runId);
    expect(state?.capabilities).toEqual({ tasks: 'unsupported', subagents: 'reported', background: 'unsupported' });
    expect(state?.dropped).toBe(2);
  });

  it('closes nothing for a line with no ops', async () => {
    const ctx = await seedRun();
    const s = sink();
    await s.apply(ctx, wire([op({ kind: 'subagent', id: 'x', seq: 1, text: 'helper' })], reported));
    const before = await stateOf(ctx.runId);
    await s.apply(ctx, wire([]));
    const after = await stateOf(ctx.runId);
    expect((await rowsOf(ctx.runId))[0]?.status).toBe('running');
    expect(after?.rev).toBe(before?.rev);
  });

  it('keeps closed items closed when a resumed run restarts its seq, and adds new items', async () => {
    const ctx = await seedRun();
    const s = sink();
    await s.apply(ctx, wire([op({ kind: 'task', id: 'old', seq: 50, text: 'Old task' })], reported));
    await withOrg(db, ORG, (tx) =>
      tx
        .update(runActivity)
        .set({ status: 'cancelled', endedAt: T0 })
        .where(and(eq(runActivity.runId, ctx.runId), eq(runActivity.itemId, 'old'))),
    );
    await s.apply(
      ctx,
      wire([
        op({ kind: 'task', id: 'old', seq: 1, text: 'Old task again' }),
        op({ kind: 'task', id: 'new', seq: 2, text: 'New task' }),
      ]),
    );
    const byId = Object.fromEntries((await rowsOf(ctx.runId)).map((r) => [r.itemId, r]));
    expect(byId['old']).toMatchObject({ status: 'cancelled', text: 'Old task' });
    expect(byId['new']).toMatchObject({ status: 'running', text: 'New task' });
    // A new line from the restarted run for the new item with a higher seq is applied.
    await s.apply(ctx, wire([op({ kind: 'task', id: 'new', seq: 3, status: 'completed' })]));
    expect((await rowsOf(ctx.runId)).find((r) => r.itemId === 'new')?.status).toBe('completed');
  });

  it('serialises concurrent lines and keeps rev monotonic', async () => {
    const ctx = await seedRun();
    const s = sink();
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        s.apply(ctx, wire([op({ kind: 'task', id: `c${i}`, seq: i + 1, text: `t${i}` })], reported)),
      ),
    );
    const rows = await rowsOf(ctx.runId);
    expect(rows).toHaveLength(8);
    expect(new Set(rows.map((r) => r.rev)).size).toBe(8);
    expect((await stateOf(ctx.runId))?.rev).toBe(8);
  });

  it('notifies with the run id when a line changes something, not for a no-op replay', async () => {
    const ctx = await seedRun();
    const s = sink();
    const line = wire([op({ kind: 'task', id: 'n', seq: 1, text: 'n' })], reported);
    notified.length = 0;
    await s.apply(ctx, line);
    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({ orgId: ORG, runId: ctx.runId });
    await s.apply(ctx, line);
    expect(notified).toHaveLength(1);
  });

  it('counts a dropped line and logs ids without the payload', async () => {
    const ctx = await seedRun();
    const s = sink();
    warnings.length = 0;
    await s.dropped(ctx);
    await s.dropped(ctx);
    expect((await stateOf(ctx.runId))?.dropped).toBe(2);
    expect(warnings[0]?.fields).toMatchObject({ runId: ctx.runId, orgId: ORG });
    expect(JSON.stringify(warnings)).not.toContain('payload');
  });

  it('has no provider branch in the sink source', () => {
    const source = readFileSync(new URL('./activity-store.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/\bif\s*\(\s*[\w.]*provider/i);
    expect(source).not.toMatch(/claude|codex|opencode/i);
  });
});
