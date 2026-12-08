import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { connections, withOrg } from '@agentdesk/db';
import type { PluginHost } from '@agentdesk/core';
import { PLUGIN_HOST } from '../src/providers/plugin-host.module';
import { signState } from '../src/connections/install-state';
import { ProjectSchedules } from '../src/projects/project-schedules';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, grant, inviteAndLogin, revoke, userIdOf } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { freshStateDir } from './helpers/fixtures';

let t: TestApp;
let alice: string;
let bob: string;
beforeAll(async () => {
  t = await createTestApp({
    env: {
      FAKE_STATE_DIR: freshStateDir(),
      PROVIDER_PLUGINS: 'github-code,github-board,fake-code,fake-board,fake-board-board',
    },
    wideFakeRepos: true,
  });
  const aliceOrg = (await createOrg(t, 'Alice', 'alice')).id;
  const bobOrg = (await createOrg(t, 'Bob', 'bob')).id;
  alice = await inviteAndLogin(t, aliceOrg, 'alice', 'owner', { type: 'org' });
  bob = await inviteAndLogin(t, bobOrg, 'bob', 'owner', { type: 'org' });
});
afterAll(async () => {
  await t.close();
});

async function install(cookie: string) {
  return t.app.inject({ method: 'POST', url: '/api/connections/fake/install', headers: { cookie } });
}

/** The path and query the provider sends the browser back to after the install (the fake plugin names it `redirect_uri`). */
function callbackPath(installUrl: string): string {
  const url = new URL(installUrl);
  return `${new URL(url.searchParams.get('redirect_uri') ?? '').pathname}?state=${encodeURIComponent(url.searchParams.get('state') ?? '')}`;
}

describe('connections', () => {
  it('fake install round-trip creates a connection visible in the list and its repos', async () => {
    const res = await install(alice);
    expect(res.statusCode).toBe(201);
    const { url } = expectContract('connections.install', res) as { url: string };
    const redirect = new URL(new URL(url).searchParams.get('redirect_uri') ?? '');
    expect(redirect.origin + redirect.pathname).toBe(`${t.config.PUBLIC_ORIGIN}/api/connections/fake/callback`);

    const cb = await t.app.inject({ method: 'GET', url: callbackPath(url), headers: { cookie: alice } });
    expect(cb.statusCode).toBe(302);
    const location = new URL(String(cb.headers['location']));
    expect(location.origin).toBe(t.config.PUBLIC_ORIGIN);
    expect(location.pathname).toBe('/o/alice/settings/connections');
    expect(location.searchParams.get('connected')).toBe('fake');
    const connectionId = location.searchParams.get('connection');
    expect(connectionId).toMatch(/^[0-9a-f-]{36}$/);

    const list = await t.app.inject({ method: 'GET', url: '/api/connections', headers: { cookie: alice } });
    const conns = expectContract('connections.list', list) as { id: string; provider: string; health: string }[];
    expect(conns.map((c) => c.id)).toEqual([connectionId]);
    expect(conns[0]).toMatchObject({ provider: 'fake', health: 'working' });

    const repos = await t.app.inject({
      method: 'GET',
      url: `/api/connections/${connectionId}/repos`,
      headers: { cookie: alice },
    });
    const parsedRepos = expectContract('connections.repos', repos) as { repoPath: string }[];
    expect(parsedRepos.length).toBeGreaterThan(0);

    // Connecting again upserts: still one connection.
    const again = await install(alice);
    await t.app.inject({
      method: 'GET',
      url: callbackPath((again.json() as { url: string }).url),
      headers: { cookie: alice },
    });
    const list2 = await t.app.inject({ method: 'GET', url: '/api/connections', headers: { cookie: alice } });
    expect(list2.json()).toHaveLength(1);
  });

  it('a reconnect keeps the connection webhook secret (R1-5)', async () => {
    const orgId = (await createOrg(t, 'Secret Keep', 'secret-keep')).id;
    const cookie = await inviteAndLogin(t, orgId, 'secret-keep', 'owner', { type: 'org' });
    const host = t.app.get<PluginHost>(PLUGIN_HOST);
    const connect = async () => {
      const u = (await install(cookie)).json() as { url: string };
      await t.app.inject({ method: 'GET', url: callbackPath(u.url), headers: { cookie } });
    };
    await connect();
    const [row] = await withOrg(t.db, orgId, (tx) => tx.select({ id: connections.id }).from(connections));
    const first = await host.webhookSecret(orgId, row?.id ?? '');
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    await connect();
    expect(await host.webhookSecret(orgId, row?.id ?? '')).toBe(first);
  });

  it('a provider that refuses the redirect lands back on Connections with connectError, and saves nothing', async () => {
    const orgId = (await createOrg(t, 'Refused', 'refused')).id;
    const cookie = await inviteAndLogin(t, orgId, 'refused', 'owner', { type: 'org' });
    const u = (await install(cookie)).json() as { url: string };
    const cb = await t.app.inject({
      method: 'GET',
      url: `${callbackPath(u.url)}&account=not-a-number`,
      headers: { cookie },
    });
    expect(cb.statusCode).toBe(302);
    expect(String(cb.headers['location'])).toBe(
      `${t.config.PUBLIC_ORIGIN}/o/refused/settings/connections?connectError=fake`,
    );
    const list = await t.app.inject({ method: 'GET', url: '/api/connections', headers: { cookie } });
    expect(list.json()).toEqual([]);
  });

  describe('sync (no sign-in token: it answers the org connections)', () => {
    it('answers the org connections and is idempotent', async () => {
      const orgId = (await createOrg(t, 'Sync One', 'sync-one')).id;
      const cookie = await inviteAndLogin(t, orgId, 'sync-one', 'owner', { type: 'org' });
      const first = await t.app.inject({ method: 'POST', url: '/api/connections/fake/sync', headers: { cookie } });
      expect(first.statusCode).toBe(201);
      expect(expectContract('connections.sync', first)).toEqual([]);
      const u = (await install(cookie)).json() as { url: string };
      await t.app.inject({ method: 'GET', url: callbackPath(u.url), headers: { cookie } });
      const second = await t.app.inject({ method: 'POST', url: '/api/connections/fake/sync', headers: { cookie } });
      const third = await t.app.inject({ method: 'POST', url: '/api/connections/fake/sync', headers: { cookie } });
      expect(expectContract('connections.sync', second)).toHaveLength(1);
      expect(expectContract('connections.sync', third)).toHaveLength(1);
    });

    it('only connection:create at org level may call it: a member, a project-only admin and another org see nothing', async () => {
      const orgA = (await createOrg(t, 'Sync A', 'sync-a')).id;
      const orgB = (await createOrg(t, 'Sync B', 'sync-b')).id;
      const ownerA = await inviteAndLogin(t, orgA, 'sync-owner-a', 'owner', { type: 'org' });
      const u = (await install(ownerA)).json() as { url: string };
      await t.app.inject({ method: 'GET', url: callbackPath(u.url), headers: { cookie: ownerA } });
      const connectionA =
        (
          (await t.app.inject({ method: 'GET', url: '/api/connections', headers: { cookie: ownerA } })).json() as {
            id: string;
          }[]
        )[0]?.id ?? '';
      const project = await t.app.inject({
        method: 'POST',
        url: '/api/projects',
        headers: { cookie: ownerA },
        payload: { connectionId: connectionA, repoPath: 'dev/demo', triggerMode: 'webhook' },
      });
      expect(project.statusCode).toBe(201);
      const projectId = (project.json() as { id: string }).id;

      const memberB = await inviteAndLogin(t, orgB, 'sync-member-b', 'member', { type: 'org' });
      const viewerB = await inviteAndLogin(t, orgB, 'sync-viewer-b', 'viewer', { type: 'org' });
      const projectAdminA = await inviteAndLogin(t, orgA, 'sync-padmin-a', 'admin', {
        type: 'project',
        projectIds: [projectId],
      });
      const sync = (cookie: string) =>
        t.app.inject({ method: 'POST', url: '/api/connections/fake/sync', headers: { cookie } });
      for (const cookie of [memberB, viewerB, projectAdminA]) expect((await sync(cookie)).statusCode).toBe(403);

      // Cross-tenant: org B's owner syncs and sees none of org A's rows.
      const ownerB = await inviteAndLogin(t, orgB, 'sync-owner-b', 'owner', { type: 'org' });
      const linkedB = await sync(ownerB);
      expect(linkedB.statusCode).toBe(201);
      expect(linkedB.json()).toEqual([]);
      const reposOfA = await t.app.inject({
        method: 'GET',
        url: `/api/connections/${connectionA}/repos`,
        headers: { cookie: ownerB },
      });
      expect(reposOfA.statusCode).toBe(404);
    });
  });

  it('other orgs cannot see or use the connection (404, empty list)', async () => {
    const list = await t.app.inject({ method: 'GET', url: '/api/connections', headers: { cookie: bob } });
    expect(expectContract('connections.list', list)).toEqual([]);
    const aliceList = await t.app.inject({ method: 'GET', url: '/api/connections', headers: { cookie: alice } });
    const id = (aliceList.json() as { id: string }[])[0]?.id;
    const repos = await t.app.inject({
      method: 'GET',
      url: `/api/connections/${id}/repos`,
      headers: { cookie: bob },
    });
    expect(repos.statusCode).toBe(404);
  });

  it('callback with a tampered, malformed or expired state is a 400', async () => {
    const res = await install(alice);
    const state = new URL((res.json() as { url: string }).url).searchParams.get('state') ?? '';
    const [payload = '', sig = ''] = state.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({ orgId: 'x', userId: 'y', exp: Date.now() + 60_000 })).toString(
      'base64url',
    );
    const cases = [`${payload}.${sig.slice(0, -2)}AA`, `${forgedPayload}.${sig}`, 'garbage', ''];
    for (const s of cases) {
      const cb = await t.app.inject({
        method: 'GET',
        url: `/api/connections/fake/callback?state=${encodeURIComponent(s)}`,
        headers: { cookie: alice },
      });
      expect(cb.statusCode, `state ${s}`).toBe(400);
    }
    const noState = await t.app.inject({
      method: 'GET',
      url: '/api/connections/fake/callback',
      headers: { cookie: alice },
    });
    expect(noState.statusCode).toBe(400);
  });

  it('rejects an expired state', async () => {
    const state = signState(t.config.BETTER_AUTH_SECRET, { orgId: 'o', userId: 'u' }, new Date(Date.now() - 3600_000));
    const cb = await t.app.inject({
      method: 'GET',
      url: `/api/connections/fake/callback?state=${encodeURIComponent(state)}`,
      headers: { cookie: alice },
    });
    expect(cb.statusCode).toBe(400);
  });

  it("a state minted for one provider is refused on another provider's callback", async () => {
    const u = (await install(alice)).json() as { url: string };
    const state = new URL(u.url).searchParams.get('state') ?? '';
    const cb = await t.app.inject({
      method: 'GET',
      url: `/api/connections/github/callback?state=${encodeURIComponent(state)}`,
      headers: { cookie: alice },
    });
    expect(cb.statusCode).toBe(400);
  });

  it('install for an unknown provider is a 404', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/connections/nope/install',
      headers: { cookie: alice },
    });
    expect(res.statusCode).toBe(404);
  });

  it('state is bound to its user: another user redeeming it gets 403, the owner can replay idempotently', async () => {
    const res = await install(alice);
    const path = callbackPath((res.json() as { url: string }).url);
    const stolen = await t.app.inject({ method: 'GET', url: path, headers: { cookie: bob } });
    expect(stolen.statusCode).toBe(403);
    expect((await t.app.inject({ method: 'GET', url: '/api/connections', headers: { cookie: bob } })).json()).toEqual(
      [],
    );
    const first = await t.app.inject({ method: 'GET', url: path, headers: { cookie: alice } });
    const replay = await t.app.inject({ method: 'GET', url: path, headers: { cookie: alice } });
    expect(first.statusCode).toBe(302);
    expect(replay.statusCode).toBe(302);
    expect(first.headers['location']).toBe(replay.headers['location']);
    const list = await t.app.inject({ method: 'GET', url: '/api/connections', headers: { cookie: alice } });
    expect(list.json()).toHaveLength(1);
  });

  it('a state signed for an org the user is not a member of is 403', async () => {
    const org = await t.db.pool.query("select id from organization where slug = 'alice'");
    const bobId = await t.db.pool.query('select id from "user" where handle = \'bob\'');
    const state = signState(t.config.BETTER_AUTH_SECRET, { orgId: org.rows[0].id, userId: bobId.rows[0].id });
    const cb = await t.app.inject({
      method: 'GET',
      url: `/api/connections/fake/callback?state=${encodeURIComponent(state)}`,
      headers: { cookie: bob },
    });
    expect(cb.statusCode).toBe(403);
  });

  it('rejects repeated query parameters (array values) on the callback', async () => {
    const cb = await t.app.inject({
      method: 'GET',
      url: '/api/connections/fake/callback?state=a&state=b',
      headers: { cookie: alice },
    });
    expect(cb.statusCode).toBe(400);
  });

  it('two orgs can both connect the fake provider (org-specific rows)', async () => {
    const carolOrg = (await createOrg(t, 'Carol', 'carol')).id;
    const daveOrg = (await createOrg(t, 'Dave', 'dave')).id;
    const carol = await inviteAndLogin(t, carolOrg, 'carol', 'owner', { type: 'org' });
    const dave = await inviteAndLogin(t, daveOrg, 'dave', 'owner', { type: 'org' });
    for (const cookie of [carol, dave]) {
      const u = (await install(cookie)).json() as { url: string };
      const cb = await t.app.inject({ method: 'GET', url: callbackPath(u.url), headers: { cookie } });
      expect(cb.statusCode).toBe(302);
      const list = await t.app.inject({ method: 'GET', url: '/api/connections', headers: { cookie } });
      expect(list.json()).toHaveLength(1);
    }
  });

  it('a successful callback resumes revoked polling projects; a failed unpause keeps token_revoked for retry', async () => {
    const erinOrg = (await createOrg(t, 'Erin', 'erin')).id;
    const erin = await inviteAndLogin(t, erinOrg, 'erin', 'owner', { type: 'org' });
    const complete = async () => {
      const u = (await install(erin)).json() as { url: string };
      const cb = await t.app.inject({ method: 'GET', url: callbackPath(u.url), headers: { cookie: erin } });
      expect(cb.statusCode).toBe(302);
      return new URL(String(cb.headers['location'])).searchParams.get('connection') ?? '';
    };
    const connectionId = await complete();
    const mk = async (repoPath: string, triggerMode: string) => {
      const res = await t.app.inject({
        method: 'POST',
        url: '/api/projects',
        headers: { cookie: erin },
        payload: { connectionId, repoPath, triggerMode, pollIntervalSeconds: 300 },
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { id: string }).id;
    };
    const failing = await mk('dev/demo', 'polling');
    const revoked = await mk('dev/demo-2', 'polling');
    const healthy = await mk('dev/demo-3', 'polling');
    const webhook = await mk('dev/demo-4', 'webhook');
    const orgId = erinOrg;
    const sql = async (text: string, params: unknown[] = []) => {
      const c = await t.db.pool.connect();
      try {
        await c.query('begin');
        await c.query("select set_config('app.org_id', $1, true)", [orgId]);
        const res = await c.query(text, params);
        await c.query('commit');
        return res.rows;
      } finally {
        c.release();
      }
    };
    await sql(
      "update poll_cursors set paused_reason = 'token_revoked', last_error = 'x', failures = 2 where project_id = any($1)",
      [[failing, revoked]],
    );
    await sql(
      "insert into poll_cursors (project_id, org_id, since, paused_reason) values ($1, $2, now(), 'token_revoked')",
      [webhook, orgId],
    );
    const reasonOf = async (id: string) =>
      (await sql('select paused_reason from poll_cursors where project_id = $1', [id]))[0]?.paused_reason ?? null;

    const schedules = t.app.get(ProjectSchedules);
    const real = schedules.unpause.bind(schedules);
    const spy = vi.spyOn(schedules, 'unpause').mockImplementation(async (id) => {
      if (id === failing) throw new Error('temporal down');
      await real(id);
    });
    t.temporal.reset();
    await complete();
    expect(await reasonOf(failing)).toBe('token_revoked');
    expect(await reasonOf(revoked)).toBeNull();
    expect(await reasonOf(healthy)).toBeNull();
    expect(await reasonOf(webhook)).toBe('token_revoked');
    expect(t.temporal.callsOfKind('scheduleUnpause').map((c) => c.scheduleId)).toEqual([`poll-${revoked}`]);
    expect((await sql('select last_error, failures from poll_cursors where project_id = $1', [revoked]))[0]).toEqual({
      last_error: null,
      failures: 0,
    });

    // Temporal is back: the next callback retries the one that kept its reason.
    spy.mockRestore();
    t.temporal.reset();
    await complete();
    expect(await reasonOf(failing)).toBeNull();
    expect(t.temporal.callsOfKind('scheduleUnpause').map((c) => c.scheduleId)).toEqual([`poll-${failing}`]);
  });

  it('a reconnected code connection resumes the code cursor of a mixed project and leaves the board cursor paused', async () => {
    const fayOrg = (await createOrg(t, 'Fay', 'fay')).id;
    const fay = await inviteAndLogin(t, fayOrg, 'fay', 'owner', { type: 'org' });
    const u = (await install(fay)).json() as { url: string };
    const cb = await t.app.inject({ method: 'GET', url: callbackPath(u.url), headers: { cookie: fay } });
    const codeConnectionId = new URL(String(cb.headers['location'])).searchParams.get('connection') ?? '';
    const board = await t.app.inject({
      method: 'POST',
      url: '/api/connections/fake-board',
      headers: { cookie: fay },
      payload: {
        method: 'key',
        fields: { site: 'https://fake-board.example.test', email: 'fay@example.test', apiKey: 'fake-secret-board1' },
      },
    });
    expect(board.statusCode, board.body).toBeLessThan(300);
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie: fay },
      payload: {
        codeConnectionId,
        repoPath: 'dev/demo',
        boardConnectionId: (board.json() as { id: string }).id,
        boardPath: 'dev/demo',
        triggerMode: 'polling',
        pollIntervalSeconds: 300,
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const projectId = (created.json() as { id: string }).id;
    const sql = async (text: string, params: unknown[] = []) => {
      const c = await t.db.pool.connect();
      try {
        await c.query('begin');
        await c.query("select set_config('app.org_id', $1, true)", [fayOrg]);
        const res = await c.query(text, params);
        await c.query('commit');
        return res.rows;
      } finally {
        c.release();
      }
    };
    await sql("update poll_cursors set paused_reason = 'token_revoked' where project_id = $1 and side = 'board'", [
      projectId,
    ]);
    await sql("update poll_cursors set paused_reason = 'token_revoked' where project_id = $1 and side = 'code'", [
      projectId,
    ]);
    const reasonOf = async (side: string) =>
      (await sql('select paused_reason from poll_cursors where project_id = $1 and side = $2', [projectId, side]))[0]
        ?.paused_reason ?? null;

    t.temporal.reset();
    const again = await t.app.inject({
      method: 'GET',
      url: callbackPath(((await install(fay)).json() as { url: string }).url),
      headers: { cookie: fay },
    });
    expect(again.statusCode).toBe(302);
    expect(await reasonOf('code')).toBeNull();
    expect(await reasonOf('board')).toBe('token_revoked');
    expect(t.temporal.callsOfKind('scheduleUnpause').map((c) => c.scheduleId)).toEqual([`poll-${projectId}`]);
  });

  it('resumes a cursor only when its own side is Polling, whatever the other side is (BR-7)', async () => {
    const gusOrg = (await createOrg(t, 'Gus', 'gus')).id;
    const gus = await inviteAndLogin(t, gusOrg, 'gus', 'owner', { type: 'org' });
    const u = (await install(gus)).json() as { url: string };
    const cb = await t.app.inject({ method: 'GET', url: callbackPath(u.url), headers: { cookie: gus } });
    const codeConnectionId = new URL(String(cb.headers['location'])).searchParams.get('connection') ?? '';
    const board = await t.app.inject({
      method: 'POST',
      url: '/api/connections/fake-board',
      headers: { cookie: gus },
      payload: {
        method: 'key',
        fields: { site: 'https://fake-board.example.test', email: 'gus@example.test', apiKey: 'fake-secret-board1' },
      },
    });
    expect(board.statusCode, board.body).toBeLessThan(300);
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie: gus },
      payload: {
        codeConnectionId,
        repoPath: 'dev/demo',
        boardConnectionId: (board.json() as { id: string }).id,
        boardPath: 'dev/demo',
        triggerMode: 'polling',
        pollIntervalSeconds: 300,
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const projectId = (created.json() as { id: string }).id;
    const sql = async (text: string, params: unknown[] = []) => {
      const c = await t.db.pool.connect();
      try {
        await c.query('begin');
        await c.query("select set_config('app.org_id', $1, true)", [gusOrg]);
        const res = await c.query(text, params);
        await c.query('commit');
        return res.rows;
      } finally {
        c.release();
      }
    };
    await sql("update poll_cursors set paused_reason = 'token_revoked' where project_id = $1 and side = 'code'", [
      projectId,
    ]);
    const codeReason = async () =>
      (await sql("select paused_reason from poll_cursors where project_id = $1 and side = 'code'", [projectId]))[0]
        ?.paused_reason ?? null;
    const reconnectCode = async () => {
      const again = await t.app.inject({
        method: 'GET',
        url: callbackPath(((await install(gus)).json() as { url: string }).url),
        headers: { cookie: gus },
      });
      expect(again.statusCode).toBe(302);
    };

    // The code side is Webhook (the board side is Polling): its cursor is not resumed.
    await sql('update projects set code_trigger_mode = $2 where id = $1', [projectId, 'webhook']);
    await reconnectCode();
    expect(await codeReason()).toBe('token_revoked');

    // The code side is Polling while the board side is Webhook: its cursor resumes.
    await sql('update projects set code_trigger_mode = $2, trigger_mode = $3 where id = $1', [
      projectId,
      'polling',
      'webhook',
    ]);
    await reconnectCode();
    expect(await codeReason()).toBeNull();
  });
});

describe('connections: permission (BR-16, connection:create re-check on the callback)', () => {
  const connectionRows = (orgId: string) =>
    withOrg(t.db, orgId, (tx) =>
      tx
        .select({ id: connections.id, linkedByUserId: connections.linkedByUserId })
        .from(connections)
        .where(eq(connections.orgId, orgId)),
    );

  it('TC-16.1 to TC-16.3: a member gets 403 on list, install and sync and no connection is created', async () => {
    const orgId = (await createOrg(t, 'Perm One', 'perm-one')).id;
    const member = await inviteAndLogin(t, orgId, 'perm-member', 'member', { type: 'org' });
    const list = await t.app.inject({ method: 'GET', url: '/api/connections', headers: { cookie: member } });
    const inst = await install(member);
    const sync = await t.app.inject({ method: 'POST', url: '/api/connections/fake/sync', headers: { cookie: member } });
    expect([list.statusCode, inst.statusCode, sync.statusCode]).toEqual([403, 403, 403]);
    expect(await connectionRows(orgId)).toEqual([]);
  });

  it('the callback refuses a state minted for an org owner once the owner role is replaced by a project member role', async () => {
    const orgId = (await createOrg(t, 'Perm Two', 'perm-two')).id;
    const owner = await inviteAndLogin(t, orgId, 'perm-owner', 'owner', { type: 'org' });
    const first = (await install(owner)).json() as { url: string };
    const done = await t.app.inject({ method: 'GET', url: callbackPath(first.url), headers: { cookie: owner } });
    const connectionId = new URL(String(done.headers['location'])).searchParams.get('connection') ?? '';
    const project = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie: owner },
      payload: { connectionId, repoPath: 'dev/demo-3', triggerMode: 'webhook' },
    });
    expect(project.statusCode).toBe(201);
    const p1 = (project.json() as { id: string }).id;
    const before = await connectionRows(orgId);
    expect(before).toHaveLength(1);

    const dan = await inviteAndLogin(t, orgId, 'perm-dan', 'owner', { type: 'org' });
    const u = (await install(dan)).json() as { url: string };
    const danId = await userIdOf(t, 'perm-dan');
    const ownerGrant = await grant(t, orgId, danId, 'owner', { type: 'org' });
    await revoke(t, orgId, ownerGrant.id);
    await grant(t, orgId, danId, 'member', { type: 'project', projectId: p1 });

    const cb = await t.app.inject({ method: 'GET', url: callbackPath(u.url), headers: { cookie: dan } });
    expect(cb.statusCode).toBe(403);
    expect(await connectionRows(orgId)).toEqual(before);
  });

  it('the callback refuses a state for an org where the user cannot create connections, even if the active org allows it', async () => {
    const activeOrg = (await createOrg(t, 'Perm Active', 'perm-active')).id;
    const stateOrg = (await createOrg(t, 'Perm State', 'perm-state')).id;
    await inviteAndLogin(t, activeOrg, 'perm-two', 'owner', { type: 'org' });
    const cookie = await inviteAndLogin(t, stateOrg, 'perm-two', 'member', { type: 'org' });
    const state = signState(t.config.BETTER_AUTH_SECRET, { orgId: stateOrg, userId: await userIdOf(t, 'perm-two') });
    const cb = await t.app.inject({
      method: 'GET',
      url: `/api/connections/fake/callback?state=${encodeURIComponent(state)}`,
      headers: { cookie },
    });
    expect(cb.statusCode).toBe(403);
    expect(await connectionRows(stateOrg)).toEqual([]);
  });
});

describe('a provider that returns its result in the address fragment', () => {
  const host = (): PluginHost => t.app.get<PluginHost>(PLUGIN_HOST);
  const fakeManifest = (): { returnsInFragment?: boolean } => {
    const provider = host().registry.get('fake');
    if (!provider) throw new Error('no fake provider');
    return provider.manifest;
  };
  beforeAll(() => {
    fakeManifest().returnsInFragment = true;
  });
  afterAll(() => {
    delete fakeManifest().returnsInFragment;
  });

  /** What the landing page reads: the state from the query. The provider's values come from the fragment (not modelled). */
  async function started(cookie: string): Promise<{ state: string; returnUrl: URL }> {
    const u = (await install(cookie)).json() as { url: string };
    const url = new URL(u.url);
    return {
      state: url.searchParams.get('state') ?? '',
      returnUrl: new URL(url.searchParams.get('redirect_uri') ?? ''),
    };
  }

  const complete = (cookie: string | undefined, body: unknown) =>
    t.app.inject({
      method: 'POST',
      url: '/api/connections/fake/callback',
      headers: cookie === undefined ? {} : { cookie },
      payload: body as object,
    });

  it('returns to the web landing page, not the API callback', async () => {
    const { returnUrl } = await started(alice);
    expect(returnUrl.origin + returnUrl.pathname).toBe(`${t.config.PUBLIC_ORIGIN}/provider-return/connect/fake`);
  });

  it('completes from a body and answers where to go; the values are not read from the query', async () => {
    const orgId = (await createOrg(t, 'Landing', 'landing')).id;
    const cookie = await inviteAndLogin(t, orgId, 'landing', 'owner', { type: 'org' });
    const { state } = await started(cookie);
    const res = await complete(cookie, { state, params: { account: '77' } });
    expect(res.statusCode, res.body).toBe(200);
    const { location } = expectContract('connections.complete', res) as { location: string };
    const target = new URL(location);
    expect(target.origin).toBe(t.config.PUBLIC_ORIGIN);
    expect(target.pathname).toBe('/o/landing/settings/connections');
    expect(target.searchParams.get('connected')).toBe('fake');
    const conns = await t.app.inject({ method: 'GET', url: '/api/connections', headers: { cookie } });
    expect(conns.json()).toHaveLength(1);
  });

  it('a value named state in params cannot replace the signed state', async () => {
    const orgId = (await createOrg(t, 'Landing State', 'landing-state')).id;
    const cookie = await inviteAndLogin(t, orgId, 'landing-state', 'owner', { type: 'org' });
    const { state } = await started(cookie);
    const res = await complete(cookie, { state, params: { state: 'forged', account: '78' } });
    expect(res.statusCode, res.body).toBe(200);
  });

  it('refuses a forged state (400) and adds no connection', async () => {
    const orgId = (await createOrg(t, 'Landing Forged', 'landing-forged')).id;
    const cookie = await inviteAndLogin(t, orgId, 'landing-forged', 'owner', { type: 'org' });
    const res = await complete(cookie, { state: 'forged.state', params: {} });
    expect(res.statusCode).toBe(400);
    const conns = await t.app.inject({ method: 'GET', url: '/api/connections', headers: { cookie } });
    expect(conns.json()).toEqual([]);
  });

  it('refuses a body without a state (400)', async () => {
    expect((await complete(alice, { params: {} })).statusCode).toBe(400);
  });

  it('refuses a state started by someone else, in another org (403)', async () => {
    const { state } = await started(alice);
    const res = await complete(bob, { state, params: { account: '79' } });
    expect(res.statusCode).toBe(403);
  });

  it('refuses a person who cannot connect (403, before the state is read) and no session (401)', async () => {
    const orgId = (await createOrg(t, 'Landing Viewer', 'landing-viewer')).id;
    const viewer = await inviteAndLogin(t, orgId, 'landing-viewer', 'viewer', { type: 'org' });
    expect((await complete(viewer, { state: 'x', params: {} })).statusCode).toBe(403);
    expect((await complete(undefined, { state: 'x', params: {} })).statusCode).toBe(401);
  });
});
