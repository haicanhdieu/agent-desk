import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { connections, inboundEvents, pendingTriggers, projects, rules, runs, withOrg } from '@agentdesk/db';
import type { IgnoredEventDto, Page } from '@agentdesk/contracts';
import { FakeStore } from '@agentdesk/plugin-fake-scm/dev';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin, suspendedOrgApp, userIdOf } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { freshStateDir, installFake, makeProject } from './helpers/fixtures';

/**
 * Adopt a refused bot command ("Start as me") and the `pendingTriggerId` of the Ignored list (BR-11 to BR-19, BR-24,
 * BR-25). Cast in org A: alice owner, ada admin, mia member, vic viewer, pat admin on P1 only. Org B: bob owner.
 * Org S is suspended after its trigger is seeded.
 */
let t: TestApp;
let orgA: string;
let orgB: string;
let orgS: string;
let p1: string;
let p2: string;
let pB: string;
let pS: string;
const c = {} as Record<'alice' | 'ada' | 'mia' | 'vic' | 'pat' | 'bob' | 'sue', string>;
let seq = 0;
let store: FakeStore;

const UNLINKED = { status: 'refused', reason: 'ignored_owner_unlinked' } as const;

beforeAll(async () => {
  const stateDir = freshStateDir();
  store = new FakeStore(stateDir);
  t = await createTestApp({ env: { FAKE_STATE_DIR: stateDir }, wideFakeRepos: true });
  orgA = (await createOrg(t, 'Alpha', 'alpha')).id;
  orgB = (await createOrg(t, 'Beta', 'beta')).id;
  orgS = (await createOrg(t, 'Sigma', 'sigma')).id;
  c.alice = await inviteAndLogin(t, orgA, 'alice', 'owner', { type: 'org' });
  c.bob = await inviteAndLogin(t, orgB, 'bob', 'owner', { type: 'org' });
  c.sue = await inviteAndLogin(t, orgS, 'sue', 'member', { type: 'org' });
  const sueOwner = await inviteAndLogin(t, orgS, 'sueowner', 'owner', { type: 'org' });
  p1 = (await makeProject(t, c.alice, await installFake(t, c.alice))).projectId;
  p2 = (await makeProject(t, c.alice, await installFake(t, c.alice))).projectId;
  pB = (await makeProject(t, c.bob, await installFake(t, c.bob))).projectId;
  pS = (await makeProject(t, sueOwner, await installFake(t, sueOwner))).projectId;
  c.ada = await inviteAndLogin(t, orgA, 'ada', 'admin', { type: 'org' });
  c.mia = await inviteAndLogin(t, orgA, 'mia', 'member', { type: 'org' });
  c.vic = await inviteAndLogin(t, orgA, 'vic', 'viewer', { type: 'org' });
  c.pat = await inviteAndLogin(t, orgA, 'pat', 'admin', { type: 'project', projectIds: [p1] });
  for (const [cookie, pid] of [
    [c.alice, p1],
    [c.alice, p2],
    [c.bob, pB],
    [sueOwner, pS],
  ] as const) {
    const res = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${pid}/rules`,
      headers: { cookie },
      payload: {
        kind: 'prompt',
        trigger: { type: 'command', command: 'code-review', labelFilter: [], target: 'issue' },
        enabled: true,
        prompt: 'review it',
      },
    });
    if (res.statusCode !== 201) throw new Error(`rule create failed: ${res.body}`);
  }
});
afterAll(async () => {
  await t.close();
});

interface Held {
  id: string;
  inboundId: string | null;
  commentId: string;
}

/** A held or refused bot command as intake stores it: its inbound event and its `pending_triggers` row, in SQL. */
async function seedHeld(
  orgId: string,
  projectId: string,
  o: {
    status: 'waiting' | 'refused' | 'started' | 'adopted';
    reason?: 'ignored_owner_unlinked' | 'ignored_owner_not_permitted';
    noInbound?: boolean;
    command?: string;
    args?: string | null;
  },
): Promise<Held> {
  // An earlier adopt left its run active, and an active run of the same spawner makes the next adopt a 409 (BR-16).
  await withOrg(t.db, orgId, (tx) => tx.update(runs).set({ status: 'succeeded' }).where(eq(runs.projectId, projectId)));
  seq += 1;
  const commentId = `pc-${seq}-${randomUUID()}`;
  // Each command is on its own ticket, so the project's runs-per-ticket cap does not count the earlier adopts.
  const ticketRef = `#${100 + seq}`;
  await store.addTicket({ repoPath: 'dev/demo', number: 100 + seq, kind: 'issue', title: 'Fix login', labels: [] });
  return withOrg(t.db, orgId, async (tx) => {
    let inboundId: string | null = null;
    if (!o.noInbound) {
      const [ev] = await tx
        .insert(inboundEvents)
        .values({
          provider: 'fake',
          channel: 'webhook',
          deliveryId: `pd-${commentId}`,
          commentId,
          orgId,
          projectId,
          outcome: o.status === 'waiting' ? 'pending_owner' : (o.reason ?? 'run_created'),
          side: 'board',
          ticketRef,
          author: 'agentdesk[bot]',
          command: o.command ?? 'code-review',
        })
        .returning({ id: inboundEvents.id });
      inboundId = ev?.id ?? null;
    }
    const [row] = await tx
      .insert(pendingTriggers)
      .values({
        orgId,
        projectId,
        inboundEventId: inboundId,
        commentId,
        side: 'board',
        ticketRef,
        ticketKind: 'issue',
        command: o.command ?? 'code-review',
        args: o.args === undefined ? 'fast' : o.args,
        author: 'agentdesk[bot]',
        authorExternalId: 'agentdesk[bot]',
        commentCreatedAt: '2026-11-12T00:00:00Z',
        channel: 'webhook',
        status: o.status,
        reason: o.reason ?? null,
        holdUntil: o.status === 'waiting' ? new Date(Date.now() + 600_000) : null,
      })
      .returning({ id: pendingTriggers.id });
    return { id: row!.id, inboundId, commentId };
  });
}

const adopt = (projectId: string, id: string, cookie?: string, payload?: object) =>
  t.app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/pending-triggers/${id}/runs`,
    ...(cookie === undefined ? {} : { headers: { cookie } }),
    ...(payload === undefined ? {} : { payload }),
  });
const ignoredList = async (projectId: string, cookie = c.alice): Promise<IgnoredEventDto[]> =>
  (
    expectContract(
      'projects.ignored',
      await t.app.inject({ method: 'GET', url: `/api/projects/${projectId}/ignored`, headers: { cookie } }),
    ) as Page<IgnoredEventDto>
  ).items;
const runsOf = (orgId: string, projectId: string) =>
  withOrg(t.db, orgId, (tx) => tx.select().from(runs).where(eq(runs.projectId, projectId)));
const runByComment = async (orgId: string, commentId: string) =>
  (await withOrg(t.db, orgId, (tx) => tx.select().from(runs).where(eq(runs.triggerCommentId, commentId))))[0];
const rowOf = async (orgId: string, id: string) =>
  (await withOrg(t.db, orgId, (tx) => tx.select().from(pendingTriggers).where(eq(pendingTriggers.id, id))))[0];

describe('adopt', () => {
  it('BR-11: a member, an admin and an owner each start a run owned by the presser, from the stored command and args', async () => {
    for (const [handle, cookie] of [
      ['mia', c.mia],
      ['ada', c.ada],
      ['alice', c.alice],
    ] as const) {
      const h = await seedHeld(orgA, p1, UNLINKED);
      expect((await ignoredList(p1)).find((e) => e.pendingTriggerId === h.id)).toBeDefined();
      t.temporal.reset();
      const res = await adopt(p1, h.id, cookie);
      expect(res.statusCode, res.body).toBe(201);
      const { runId } = expectContract('pendingTriggers.runsCreate', res) as { runId: string };
      const run = await runByComment(orgA, h.commentId);
      expect(run).toMatchObject({
        id: runId,
        ownerUserId: await userIdOf(t, handle),
        originRunId: null,
        triggerSource: 'manual',
        command: 'code-review',
        args: 'fast',
        inboundEventId: h.inboundId,
      });
      expect(await rowOf(orgA, h.id)).toMatchObject({ status: 'adopted', runId, adoptedByUserId: run?.ownerUserId });
      expect(t.temporal.callsOfKind('start').map((x) => x.workflowId)).toContain(`run-${runId}`);
      expect((await ignoredList(p1)).find((e) => e.id === h.inboundId)).toBeUndefined();
    }
  });

  it('the stored row decides the args: a request body is ignored', async () => {
    const h = await seedHeld(orgA, p1, UNLINKED);
    const res = await adopt(p1, h.id, c.mia, { args: 'rm -rf', command: 'other', userId: 'x' });
    expect(res.statusCode, res.body).toBe(201);
    expect(await runByComment(orgA, h.commentId)).toMatchObject({ args: 'fast', command: 'code-review' });
  });

  it('#772: a command refused as unlinked still starts by hand after its side gets no automatic trigger', async () => {
    const h = await seedHeld(orgA, p1, UNLINKED);
    const setMode = async (triggerMode: 'polling' | 'none') => {
      const res = await t.app.inject({
        method: 'PATCH',
        url: `/api/projects/${p1}`,
        headers: { cookie: c.alice },
        payload: { triggerMode },
      });
      expect(res.statusCode, res.body).toBe(200);
    };
    await setMode('none');
    try {
      const res = await adopt(p1, h.id, c.mia);
      expect(res.statusCode, res.body).toBe(201);
      expect(await runByComment(orgA, h.commentId)).toMatchObject({ triggerSource: 'manual' });
      expect((await rowOf(orgA, h.id))?.status).toBe('adopted');
    } finally {
      await setMode('polling');
    }
  });

  it('BR-12: a viewer gets 403 and no run starts', async () => {
    const h = await seedHeld(orgA, p1, UNLINKED);
    expect((await adopt(p1, h.id, c.vic)).statusCode).toBe(403);
    expect(await runByComment(orgA, h.commentId)).toBeUndefined();
    expect((await rowOf(orgA, h.id))?.status).toBe('refused');
  });

  it('BR-13: the permission is checked before the lookup, so a viewer gets 403 even on an unknown id', async () => {
    expect((await adopt(p1, randomUUID(), c.vic)).statusCode).toBe(403);
  });

  it('BR-13: an admin on P1 adopting a P2 trigger gets 404, and org B gets 404 for org A ids', async () => {
    const h2 = await seedHeld(orgA, p2, UNLINKED);
    const h1 = await seedHeld(orgA, p1, UNLINKED);
    expect((await adopt(p2, h2.id, c.pat)).statusCode).toBe(404);
    // the P2 trigger by way of P1's path
    expect((await adopt(p1, h2.id, c.pat)).statusCode).toBe(404);
    expect((await adopt(p1, h1.id, c.bob)).statusCode).toBe(404);
    expect((await adopt(pB, h1.id, c.bob)).statusCode).toBe(404);
    expect((await adopt(p1, randomUUID(), c.alice)).statusCode).toBe(404);
    expect(await runByComment(orgA, h1.commentId)).toBeUndefined();
    expect(await runByComment(orgA, h2.commentId)).toBeUndefined();
    // and the scoped admin can adopt in P1
    expect((await adopt(p1, h1.id, c.pat)).statusCode).toBe(201);
  });

  it('BR-13: no session is 401', async () => {
    const h = await seedHeld(orgA, p1, UNLINKED);
    expect((await adopt(p1, h.id)).statusCode).toBe(401);
  });

  it('BR-13: a member of a suspended org gets 403 and no run starts', async () => {
    const h = await seedHeld(orgS, pS, UNLINKED);
    await suspendedOrgApp(t, orgS);
    expect((await adopt(pS, h.id, c.sue)).statusCode).toBe(403);
    expect(await runsOf(orgS, pS)).toHaveLength(0);
  });

  it('BR-14: an adopted or started trigger answers 409 and starts no second run', async () => {
    const h = await seedHeld(orgA, p1, UNLINKED);
    expect((await adopt(p1, h.id, c.mia)).statusCode).toBe(201);
    expect((await adopt(p1, h.id, c.mia)).statusCode).toBe(409);
    const started = await seedHeld(orgA, p1, { status: 'started' });
    expect((await adopt(p1, started.id, c.mia)).statusCode).toBe(409);
    expect((await runsOf(orgA, p1)).filter((r) => r.triggerCommentId === h.commentId)).toHaveLength(1);
  });

  it('BR-14: two presses at once give one 201, one 409 and one run', async () => {
    const h = await seedHeld(orgA, p1, UNLINKED);
    const both = await Promise.all([adopt(p1, h.id, c.mia), adopt(p1, h.id, c.ada)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect((await runsOf(orgA, p1)).filter((r) => r.triggerCommentId === h.commentId)).toHaveLength(1);
  });

  it('BR-15 and BR-19: a not-permitted refusal and a waiting hold answer 409', async () => {
    const np = await seedHeld(orgA, p1, { status: 'refused', reason: 'ignored_owner_not_permitted' });
    const waiting = await seedHeld(orgA, p1, { status: 'waiting' });
    expect((await adopt(p1, np.id, c.alice)).statusCode).toBe(409);
    expect((await adopt(p1, waiting.id, c.alice)).statusCode).toBe(409);
    expect(await runByComment(orgA, np.commentId)).toBeUndefined();
    expect(await runByComment(orgA, waiting.commentId)).toBeUndefined();
  });

  it('BR-16: a spawner that is off answers 409 with the reason and stays adoptable', async () => {
    const h = await seedHeld(orgA, p2, UNLINKED);
    const setEnabled = (enabled: boolean) =>
      withOrg(t.db, orgA, (tx) => tx.update(rules).set({ enabled }).where(eq(rules.projectId, p2)));
    await setEnabled(false);
    const res = await adopt(p2, h.id, c.alice);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { detail: string }).detail.length).toBeGreaterThan(0);
    expect((await rowOf(orgA, h.id))?.status).toBe('refused');
    await setEnabled(true);
    expect((await adopt(p2, h.id, c.alice)).statusCode).toBe(201);
  });

  it('BR-16: a connection that needs a reconnect answers 409 with the reason and stays adoptable', async () => {
    const pid = (await makeProject(t, c.alice, await installFake(t, c.alice))).projectId;
    const made = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${pid}/rules`,
      headers: { cookie: c.alice },
      payload: {
        kind: 'prompt',
        trigger: { type: 'command', command: 'code-review', labelFilter: [], target: 'issue' },
        enabled: true,
        prompt: 'review it',
      },
    });
    expect(made.statusCode, made.body).toBe(201);
    const h = await seedHeld(orgA, pid, UNLINKED);
    const [proj] = await withOrg(t.db, orgA, (tx) =>
      tx.select({ conn: projects.codeConnectionId }).from(projects).where(eq(projects.id, pid)),
    );
    const setStatus = (status: string) =>
      withOrg(t.db, orgA, (tx) => tx.update(connections).set({ status }).where(eq(connections.id, proj!.conn!)));
    await setStatus('revoked');
    const res = await adopt(pid, h.id, c.alice);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { detail: string }).detail).toContain('needs_reconnect');
    expect((await rowOf(orgA, h.id))?.status).toBe('refused');
    await setStatus('active');
    expect((await adopt(pid, h.id, c.alice)).statusCode).toBe(201);
  });
});

describe('ignored list', () => {
  it('BR-18: pendingTriggerId is set for a refused-unlinked row only', async () => {
    const unlinked = await seedHeld(orgA, p2, UNLINKED);
    const notPermitted = await seedHeld(orgA, p2, { status: 'refused', reason: 'ignored_owner_not_permitted' });
    const waiting = await seedHeld(orgA, p2, { status: 'waiting' });
    const preChange = await withOrg(t.db, orgA, async (tx) => {
      const [ev] = await tx
        .insert(inboundEvents)
        .values({
          provider: 'fake',
          channel: 'webhook',
          deliveryId: `pre-${randomUUID()}`,
          commentId: `pre-${randomUUID()}`,
          orgId: orgA,
          projectId: p2,
          outcome: 'ignored_owner_unlinked',
          side: 'board',
          ticketRef: '#7',
          author: 'alice',
          command: 'code-review',
        })
        .returning({ id: inboundEvents.id });
      return ev!.id;
    });
    const items = await ignoredList(p2);
    const byInbound = (id: string | null) => items.find((e) => e.id === id);
    expect(byInbound(unlinked.inboundId)?.pendingTriggerId).toBe(unlinked.id);
    expect(byInbound(notPermitted.inboundId)?.pendingTriggerId).toBeNull();
    expect(byInbound(notPermitted.inboundId)).toBeDefined();
    // BR-19: a waiting row is not an ignored event
    expect(byInbound(waiting.inboundId)).toBeUndefined();
    expect(byInbound(preChange)?.pendingTriggerId).toBeNull();
    expect((await adopt(p2, notPermitted.id, c.alice)).statusCode).toBe(409);
  });

  it('BR-18: an adopted row leaves the list, and a trigger of another project never attaches its id', async () => {
    const h = await seedHeld(orgA, p1, UNLINKED);
    expect((await adopt(p1, h.id, c.alice)).statusCode).toBe(201);
    expect((await ignoredList(p1)).find((e) => e.id === h.inboundId)).toBeUndefined();
    // a row of P1 whose inbound event is stored under P2 is not matched
    const other = await seedHeld(orgA, p1, UNLINKED);
    await withOrg(t.db, orgA, (tx) =>
      tx
        .update(inboundEvents)
        .set({ projectId: p2 })
        .where(and(eq(inboundEvents.id, other.inboundId!))),
    );
    expect((await ignoredList(p2)).find((e) => e.id === other.inboundId)?.pendingTriggerId).toBeNull();
  });
});
