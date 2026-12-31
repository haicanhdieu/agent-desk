import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { deliverPendingReply, type IntakeDeps, type ProjectContext } from '../src/intake/process-ticket-event';
import type { HostConnectionRow } from '../src/providers/host';

interface Row {
  id: string;
  projectId: string;
  commentId: string;
  outcome: string;
  detail: string | null;
}

// The decision rows, in memory: a select returns the other rows whose values the condition names.
const store = vi.hoisted((): { rows: Row[] } => ({ rows: [] }));

vi.mock('@agentdesk/db', async (original) => ({
  ...(await original<typeof import('@agentdesk/db')>()),
  withOrg: async (_db: unknown, _orgId: string, work: (tx: unknown) => Promise<unknown>) => {
    const { rows } = store;
    const params = (cond: SQL): unknown[] => new PgDialect().sqlToQuery(cond).params;
    return work({
      execute: async () => undefined,
      select: () => ({
        from: () => ({
          where: (cond: SQL) => ({
            limit: async () => {
              const named = params(cond);
              return rows.filter(
                (r) => !named.includes(r.id) && [r.projectId, r.commentId, r.detail].every((v) => named.includes(v)),
              );
            },
          }),
        }),
      }),
      update: () => ({
        set: (values: Partial<Row>) => ({
          where: async (cond: SQL) => {
            const named = params(cond);
            rows.filter((r) => named.includes(r.id)).forEach((r) => Object.assign(r, values));
          },
        }),
      }),
    });
  },
}));

const connection: HostConnectionRow = {
  id: 'conn-1',
  orgId: 'o1',
  provider: 'fake',
  externalId: '1',
  config: {},
  status: 'ok',
  capabilities: { code: true, board: true },
};

const project: ProjectContext = {
  triggerMode: 'webhook',
  codeTriggerMode: 'webhook',
  repoPath: 'r',
  boardPath: 'b',
  defaultBranch: null,
  maxRunsPerTicket: 3,
  board: connection,
  code: connection,
};

describe('the notice for a reply refused because a person typed', () => {
  it('is posted once when the same comment arrives again under another delivery id', async () => {
    const row = (id: string): Row => ({ id, projectId: 'p1', commentId: 'c1', outcome: 'received', detail: null });
    store.rows = [row('in-1'), row('in-2')];
    const comment = vi.fn(async () => undefined);
    const deps = {
      deliverReply: vi.fn<IntakeDeps['deliverReply']>(async () => 'typed_into'),
      host: { bind: async () => ({ board: () => ({ comment }) }) },
      // Cast: this path reads only these two members (of the host, only bind().board().comment); the db is mocked above.
    } as unknown as IntakeDeps;
    const deliver = (inboundId: string) =>
      deliverPendingReply(
        deps,
        { orgId: 'o1', projectId: 'p1' },
        {
          inboundId,
          reply: { text: 'Use Postgres', commentId: 'c1', login: 'dev' },
          notice: { side: 'board', project, ticketRef: '7', ticketKind: 'issue' },
        },
        'r1',
      );

    await deliver('in-1');
    await deliver('in-2');

    expect(comment).toHaveBeenCalledTimes(1);
    expect(store.rows.map((r) => r.outcome)).toEqual(['ignored_reply_not_waiting', 'ignored_reply_not_waiting']);
  });
});
