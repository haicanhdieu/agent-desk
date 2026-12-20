import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withOrg } from '@agentdesk/db';
import type { Page, SetupScriptDto, SetupScriptVersionDto } from '@agentdesk/contracts';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin, userIdOf } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { freshStateDir, installFake, makeProject } from './helpers/fixtures';
import { createRunner, defaultRunnerId } from './helpers/runners';

let t: TestApp;
let alice: string;
let bob: string;
let bobOrg: string;
let carol: string;
let aliceOrg: string;
let connectionId: string;
let projectId: string;

beforeAll(async () => {
  t = await createTestApp({ env: { FAKE_STATE_DIR: freshStateDir() }, wideFakeRepos: true });
  aliceOrg = (await createOrg(t, 'Alice', 'alice')).id;
  bobOrg = (await createOrg(t, 'Bob', 'bob')).id;
  alice = await inviteAndLogin(t, aliceOrg, 'alice', 'owner', { type: 'org' });
  bob = await inviteAndLogin(t, bobOrg, 'bob', 'owner', { type: 'org' });
  // carol is a plain member of alice's org (not the project's creator, not the owner).
  carol = await inviteAndLogin(t, aliceOrg, 'carol', 'member', { type: 'org' });
  connectionId = await installFake(t, alice);
});
afterAll(async () => {
  await t.close();
});

const base = (id = projectId) => `/api/projects/${id}/setup-script`;
const put = (payload: object, cookie = alice, id = projectId) =>
  t.app.inject({ method: 'PUT', url: base(id), headers: { cookie }, payload });
const get = (path = '', cookie = alice, id = projectId) =>
  t.app.inject({ method: 'GET', url: base(id) + path, headers: { cookie } });

/** Each test works on its own project (alice is its creator) so version numbers start from none. */
async function freshProject(): Promise<void> {
  projectId = (await makeProject(t, alice, connectionId)).projectId;
}

describe('setup script API', () => {
  it('GET with no versions is null', async () => {
    await freshProject();
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(expectContract('setupScript.get', res)).toBeNull();
  });

  it('PUT creates v1, then v2 on the current base; a stale base is a 409 problem', async () => {
    await freshProject();
    const v1 = await put({ body: 'echo 1', baseVersion: null, note: 'first' });
    expect(v1.statusCode).toBe(200);
    expect(expectContract('setupScript.put', v1)).toMatchObject({
      version: 1,
      body: 'echo 1',
      note: 'first',
      createdBy: 'alice',
    });
    const v2 = await put({ body: 'echo 2', baseVersion: 1 });
    expect((expectContract('setupScript.put', v2) as SetupScriptDto).version).toBe(2);
    const stale = await put({ body: 'echo 3', baseVersion: 1 });
    expect(stale.statusCode).toBe(409);
    expect(stale.headers['content-type']).toContain('application/problem+json');
    const nullBase = await put({ body: 'echo 3', baseVersion: null });
    expect(nullBase.statusCode).toBe(409);
    expect(((await get()).json() as SetupScriptDto).version).toBe(2);
  });

  it('stores body byte-exact: CRLF, no trailing newline, emoji', async () => {
    await freshProject();
    const body = 'echo "héllo 🚀"\r\nnpm ci\r\n\r\nexit 0';
    expect((await put({ body, baseVersion: null })).statusCode).toBe(200);
    const cur = (await get().then((r) => r.json())) as SetupScriptDto;
    expect(cur.body).toBe(body);
    const stored = await withOrg(t.db, aliceOrg, (tx) =>
      tx.execute(sql`select body from setup_script_versions where project_id = ${projectId}`),
    );
    expect((stored.rows[0] as { body: string }).body).toBe(body);
  });

  it('rejects 65537 bytes with 400 and accepts exactly 65536', async () => {
    await freshProject();
    expect((await put({ body: 'a'.repeat(65537), baseVersion: null })).statusCode).toBe(400);
    expect((await put({ body: 'a'.repeat(65536), baseVersion: null })).statusCode).toBe(200);
  });

  it('rejects a NUL character with 400 (never a 500 that could log the body)', async () => {
    await freshProject();
    const res = await put({ body: 'a\u0000b', baseVersion: null });
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain('a\u0000b');
  });

  it('allows an empty body (no setup)', async () => {
    await freshProject();
    const res = await put({ body: '', baseVersion: null });
    expect((expectContract('setupScript.put', res) as SetupScriptDto).body).toBe('');
  });

  it('member: PUT 403 and GET 403 (issue 216); another org 404', async () => {
    await freshProject();
    await put({ body: 'echo a', baseVersion: null });
    expect((await put({ body: 'x', baseVersion: 1 }, carol)).statusCode).toBe(403);
    expect((await get('', carol)).statusCode).toBe(403);
    expect((await get('/versions', carol)).statusCode).toBe(403);
    expect((await get('/versions/1', carol)).statusCode).toBe(403);
    expect((await put({ body: 'x', baseVersion: 1 }, bob)).statusCode).toBe(404);
    expect((await get('', bob)).statusCode).toBe(404);
    expect((await get('/versions', bob)).statusCode).toBe(404);
    expect((await get('/versions/1', bob)).statusCode).toBe(404);
    expect(((await get().then((r) => r.json())) as SetupScriptDto).version).toBe(1);
  });

  it('PUT to an unknown project is 404', async () => {
    expect((await put({ body: 'x', baseVersion: null }, alice, randomUUID())).statusCode).toBe(404);
  });

  it('versions list has no body; version N returns its body; unknown version 404; huge version 400', async () => {
    await freshProject();
    await put({ body: 'one', baseVersion: null });
    await put({ body: 'two', baseVersion: 1, note: 'n2' });
    const listRes = await get('/versions');
    const list = (expectContract('setupScript.versions', listRes) as Page<SetupScriptVersionDto>).items;
    expect(list.map((v) => v.version)).toEqual([2, 1]);
    for (const v of (listRes.json() as { items: object[] }).items) expect(v).not.toHaveProperty('body');
    const v1 = expectContract('setupScript.version', await get('/versions/1')) as SetupScriptDto;
    expect(v1.body).toBe('one');
    expect((await get('/versions/3')).statusCode).toBe(404);
    expect((await get('/versions/9999999999')).statusCode).toBe(400);
  });

  it('pages the version history newest first with a total', async () => {
    await freshProject();
    await withOrg(t.db, aliceOrg, (tx) =>
      tx.execute(sql`insert into setup_script_versions (project_id, org_id, version, body, created_by)
        select ${projectId}::uuid, ${aliceOrg}::uuid, g, 'echo ' || g, 'alice' from generate_series(1, 23) g`),
    );
    const one = expectContract('setupScript.versions', await get('/versions')) as Page<SetupScriptVersionDto>;
    expect(one).toMatchObject({ page: 1, pageSize: 20, total: 23 });
    expect(one.items.map((v) => v.version)).toEqual(Array.from({ length: 20 }, (_, i) => 23 - i));
    const two = expectContract('setupScript.versions', await get('/versions?page=2')) as Page<SetupScriptVersionDto>;
    expect(two.items.map((v) => v.version)).toEqual([3, 2, 1]);
    const past = await get('/versions?page=3');
    expect(past.statusCode).toBe(200);
    expect(past.json()).toMatchObject({ items: [], page: 3, total: 23 });
  });

  it('rejects version history page bounds with 400 and another org project with 404', async () => {
    await freshProject();
    for (const q of ['?page=0', '?pageSize=101', '?pageSize=0', '?page=2147483648']) {
      expect((await get(`/versions${q}`)).statusCode, q).toBe(400);
    }
    expect((await get('/versions?page=1', bob)).statusCode).toBe(404);
  });

  it('restore is a PUT with version N body, creating N+1', async () => {
    await freshProject();
    await put({ body: 'one', baseVersion: null });
    await put({ body: 'two', baseVersion: 1 });
    const old = (await get('/versions/1').then((r) => r.json())) as SetupScriptDto;
    const restored = (await put({ body: old.body, baseVersion: 2, note: 'restore v1' }).then((r) =>
      r.json(),
    )) as SetupScriptDto;
    expect(restored).toMatchObject({ version: 3, body: 'one' });
    expect(((await get('/versions').then((r) => r.json())) as { total: number }).total).toBe(3);
  });

  it('versions stay readable, with the user id as createdBy, after the creator user row is deleted', async () => {
    await freshProject();
    const dave = await inviteAndLogin(t, aliceOrg, 'dave', 'owner', { type: 'org' });
    const daveId = await userIdOf(t, 'dave');
    await put({ body: 'one', baseVersion: null });
    expect((await put({ body: 'two', baseVersion: 1 }, dave)).statusCode).toBe(200);
    await t.db.pool.query(`delete from "user" where id = $1`, [daveId]);

    const cur = (await get().then((r) => r.json())) as SetupScriptDto;
    expect(cur).toMatchObject({ version: 2, body: 'two', createdBy: daveId });
    const list = ((await get('/versions').then((r) => r.json())) as Page<SetupScriptVersionDto>).items;
    expect(list.map((v) => [v.version, v.createdBy])).toEqual([
      [2, daveId],
      [1, 'alice'],
    ]);
    expect(((await get('/versions/2').then((r) => r.json())) as SetupScriptDto).body).toBe('two');
    expect((await put({ body: 'three', baseVersion: 2 })).statusCode).toBe(200);
  });

  it('two parallel PUTs with the same base: exactly one wins', async () => {
    await freshProject();
    const [a, b] = await Promise.all([put({ body: 'A', baseVersion: null }), put({ body: 'B', baseVersion: null })]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
  });

  it('audit_log payload carries sha256 and bytes, never the script', async () => {
    await freshProject();
    const body = 'echo SECRET_VALUE_DO_NOT_LOG 🚀';
    await put({ body, baseVersion: null, note: 'audited' });
    // The compat project route acts on the project's default runner, so the row targets that runner.
    const runnerId = await defaultRunnerId(t, aliceOrg, projectId);
    const rows = await withOrg(t.db, aliceOrg, (tx) =>
      tx.execute(sql`select payload from audit_log where action = 'PUT setupScript.put' and target_id = ${runnerId}`),
    );
    expect(rows.rows).toHaveLength(1);
    const payload = (rows.rows[0] as { payload: Record<string, unknown> }).payload;
    expect(payload).not.toHaveProperty('body');
    expect(payload).toMatchObject({
      sha256: createHash('sha256').update(body, 'utf8').digest('hex'),
      bytes: Buffer.byteLength(body, 'utf8'),
      note: 'audited',
      baseVersion: null,
    });
    expect(JSON.stringify(rows.rows)).not.toContain('SECRET_VALUE_DO_NOT_LOG');
  });
});

describe('setup script API: permission (BR-33, BR-29)', () => {
  it('TC-33.7: a member cannot put the setup script; it is unchanged on reread', async () => {
    await freshProject();
    expect((await put({ body: 'echo keep', baseVersion: null })).statusCode).toBe(200);
    const member = await inviteAndLogin(t, aliceOrg, 'script-member', 'member', { type: 'org' });
    const res = await put({ body: 'echo evil', baseVersion: 1 }, member);
    expect(res.statusCode).toBe(403);
    expect((await get().then((r) => r.json())) as SetupScriptDto).toMatchObject({ version: 1, body: 'echo keep' });
    const versions = expectContract('setupScript.versions', await get('/versions')) as Page<SetupScriptVersionDto>;
    expect(versions.total).toBe(1);
  });

  it('TC-29.2: an admin on P1 only can put the setup script on P1 and gets 404 on another project', async () => {
    await freshProject();
    const other = (await makeProject(t, alice, connectionId)).projectId;
    const admin = await inviteAndLogin(t, aliceOrg, 'script-admin', 'admin', {
      type: 'project',
      projectIds: [projectId],
    });
    const res = await put({ body: 'echo admin', baseVersion: null }, admin);
    expect(res.statusCode).toBe(200);
    expect(expectContract('setupScript.put', res)).toMatchObject({ version: 1, body: 'echo admin' });
    expect((await put({ body: 'echo admin', baseVersion: null }, admin, other)).statusCode).toBe(404);
  });
});

describe('setup script per runner (BR-22, BR-23, BR-54)', () => {
  const rbase = (id: string) => `/api/runners/${id}/setup-script`;
  const rput = (id: string, payload: object, cookie = alice) =>
    t.app.inject({ method: 'PUT', url: rbase(id), headers: { cookie }, payload });
  const rget = (id: string, path = '', cookie = alice) =>
    t.app.inject({ method: 'GET', url: rbase(id) + path, headers: { cookie } });

  it('each runner starts at v1 and saving runner A leaves runner B at its own version', async () => {
    await freshProject();
    const ra = await createRunner(t, alice, projectId, { name: 'script-a' });
    const rb = await createRunner(t, alice, projectId, { name: 'script-b' });
    expect(expectContract('runnerSetupScript.get', await rget(ra.id))).toBeNull();
    expect(expectContract('runnerSetupScript.put', await rput(ra.id, { body: 'a1', baseVersion: null }))).toMatchObject(
      {
        version: 1,
      },
    );
    expect((await rput(ra.id, { body: 'a2', baseVersion: 1 })).statusCode).toBe(200);
    expect(expectContract('runnerSetupScript.put', await rput(rb.id, { body: 'b1', baseVersion: null }))).toMatchObject(
      {
        version: 1,
        body: 'b1',
      },
    );
    expect((await rget(ra.id).then((r) => r.json())) as SetupScriptDto).toMatchObject({ version: 2, body: 'a2' });
    expect((await rget(rb.id).then((r) => r.json())) as SetupScriptDto).toMatchObject({ version: 1, body: 'b1' });
    // a stale base on B is refused even though A is at 2
    expect((await rput(rb.id, { body: 'x', baseVersion: 2 })).statusCode).toBe(409);
  });

  it('versions and the version item are per runner; a bad version is 422 and an unknown one 404', async () => {
    await freshProject();
    const ra = await createRunner(t, alice, projectId, { name: 'ver-a' });
    const rb = await createRunner(t, alice, projectId, { name: 'ver-b' });
    await rput(ra.id, { body: 'one', baseVersion: null });
    await rput(ra.id, { body: 'two', baseVersion: 1 });
    const list = expectContract(
      'runnerSetupScript.versions',
      await rget(ra.id, '/versions'),
    ) as Page<SetupScriptVersionDto>;
    expect(list.items.map((v) => v.version)).toEqual([2, 1]);
    expect((expectContract('runnerSetupScript.versions', await rget(rb.id, '/versions')) as Page<unknown>).total).toBe(
      0,
    );
    expect(expectContract('runnerSetupScript.version', await rget(ra.id, '/versions/1'))).toMatchObject({
      body: 'one',
    });
    expect((await rget(rb.id, '/versions/1')).statusCode).toBe(404);
    expect((await rget(ra.id, '/versions/0')).statusCode).toBe(422);
    expect((await rget(ra.id, '/versions/abc')).statusCode).toBe(422);
  });

  it('the project routes are compat aliases on the default runner', async () => {
    await freshProject();
    const def = await defaultRunnerId(t, aliceOrg, projectId);
    expect((await put({ body: 'compat', baseVersion: null })).statusCode).toBe(200);
    expect((await rget(def).then((r) => r.json())) as SetupScriptDto).toMatchObject({ version: 1, body: 'compat' });
    expect((await rput(def, { body: 'via runner', baseVersion: 1 })).statusCode).toBe(200);
    expect((await get().then((r) => r.json())) as SetupScriptDto).toMatchObject({ version: 2, body: 'via runner' });
    const other = await createRunner(t, alice, projectId, { name: 'compat-other' });
    expect(
      (await t.app.inject({ method: 'POST', url: `/api/runners/${other.id}/default`, headers: { cookie: alice } }))
        .statusCode,
    ).toBe(200);
    expect(expectContract('setupScript.get', await get())).toBeNull();
    expect((await put({ body: 'on new default', baseVersion: null })).statusCode).toBe(200);
    expect((await rget(other.id).then((r) => r.json())) as SetupScriptDto).toMatchObject({ body: 'on new default' });
  });

  it('is 403 per missing permission, 404 for another project, another org and an unknown runner, 401 signed out', async () => {
    await freshProject();
    const mine = projectId;
    const ra = await createRunner(t, alice, mine, { name: 'script-access' });
    await freshProject();
    const foreign = await defaultRunnerId(t, aliceOrg, projectId);
    const admin = await inviteAndLogin(t, aliceOrg, 'rscript-admin', 'admin', { type: 'project', projectIds: [mine] });
    expect((await rput(ra.id, { body: 'x', baseVersion: null }, carol)).statusCode).toBe(403);
    expect((await rget(ra.id, '', carol)).statusCode).toBe(403);
    expect((await rget(ra.id, '/versions/1', carol)).statusCode).toBe(403);
    expect((await rput(ra.id, { body: 'ok', baseVersion: null }, admin)).statusCode).toBe(200);
    expect((await rput(foreign, { body: 'x', baseVersion: null }, admin)).statusCode).toBe(404);
    expect((await rget(foreign, '', admin)).statusCode).toBe(404);
    expect((await rget(ra.id, '', bob)).statusCode).toBe(404);
    expect((await rput(ra.id, { body: 'x', baseVersion: 1 }, bob)).statusCode).toBe(404);
    expect((await rget(randomUUID())).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: rbase(ra.id) })).statusCode).toBe(401);
    expect((await rget(ra.id).then((r) => r.json())) as SetupScriptDto).toMatchObject({ version: 1, body: 'ok' });
  });
});
