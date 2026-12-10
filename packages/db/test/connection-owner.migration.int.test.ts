import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPgAt } from './helpers/pg';

// Migrations 0065 (connection owner, nullable project sides), 0066 (strict resolve_project) and 0067 (owner required,
// applied in a later release) on a database that already holds org-level connections shared by projects.
describe('connection owner migrations (0065, 0066, 0067)', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const org = randomUUID();
  const ids = {
    p1: '', // code and board on cOne
    p2: '', // code on cCode, board on cBoard
    p3: '', // code and board on the shared cShared
    p4: '', // code and board on the shared cShared
    cOne: '',
    cCode: '',
    cBoard: '',
    cShared: '',
    cUnused: '',
  };

  const inOrg = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [org]);
      const r = await client.query<T>(sql, params);
      await client.query('commit');
      return r.rows;
    } finally {
      await client.end();
    }
  };
  const code = (p: Promise<unknown>) =>
    p.then(
      () => undefined,
      (e: { code?: string }) => e.code,
    );
  const insertConnection = async (externalId: string, owner: string | null): Promise<string> =>
    (
      await inOrg<{ id: string }>(
        `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
         values ($1, 'fake', '{"code":true,"board":true}', $2, 'acct', $3) returning id`,
        [org, externalId, owner],
      )
    )[0]?.id ?? '';
  const insertProject = async (name: string): Promise<string> =>
    (
      await inOrg<{ id: string }>(
        `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
         values ($1, $2, '', null, null) returning id`,
        [org, name],
      )
    )[0]?.id ?? '';
  const owners = async (): Promise<Record<string, string | null>> => {
    const rows = await inOrg<{ id: string; owner_project_id: string | null }>(
      'select id, owner_project_id from connections where org_id = $1',
      [org],
    );
    return Object.fromEntries(rows.map((r) => [r.id, r.owner_project_id]));
  };

  beforeAll(async () => {
    old = await startPgAt('0064_drop_linked_accounts');
    const run = async (sql: string, params: unknown[]): Promise<string> =>
      (await inOrg<{ id: string }>(sql, params))[0]?.id ?? '';
    const owner = new pg.Client({ connectionString: old.ownerUrl });
    await owner.connect();
    try {
      await owner.query(`insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [org]);
    } finally {
      await owner.end();
    }
    const conn = (externalId: string) =>
      run(
        `insert into connections (org_id, provider, capabilities, external_id, account_name)
         values ($1, 'fake', '{"code":true,"board":true}', $2, 'acct') returning id`,
        [org, externalId],
      );
    ids.cOne = await conn('c-one');
    ids.cCode = await conn('c-code');
    ids.cBoard = await conn('c-board');
    ids.cShared = await conn('c-shared');
    ids.cUnused = await conn('c-unused');
    const project = (name: string, repo: string, codeId: string, boardId: string) =>
      run(
        `insert into projects (org_id, name, repo_path, board_path, code_connection_id, board_connection_id)
         values ($1, $2, $3, $3, $4, $5) returning id`,
        [org, name, repo, codeId, boardId],
      );
    ids.p1 = await project('p1', 'acme/one', ids.cOne, ids.cOne);
    ids.p2 = await project('p2', 'acme/two', ids.cCode, ids.cBoard);
    ids.p3 = await project('p3', 'acme/three', ids.cShared, ids.cShared);
    ids.p4 = await project('p4', 'acme/four', ids.cShared, ids.cShared);
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('0065 assigns the owner of a connection used by exactly one project (code or board)', async () => {
    const o = await owners();
    expect(o[ids.cOne]).toBe(ids.p1);
    expect(o[ids.cCode]).toBe(ids.p2);
    expect(o[ids.cBoard]).toBe(ids.p2);
  });

  it('0065 leaves shared and unused connections owner-null', async () => {
    const o = await owners();
    expect(o[ids.cShared]).toBeNull();
    expect(o[ids.cUnused]).toBeNull();
  });

  it('refuses a new owner-null connection', async () => {
    expect(await code(insertConnection('c-new-null', null))).toBe('23514');
  });

  it('updates a legacy owner-null connection', async () => {
    const updated = await inOrg<{ status: string }>(
      `update connections set status = 'revoked' where id = $1 returning status`,
      [ids.cUnused],
    );
    expect(updated).toEqual([{ status: 'revoked' }]);
    await inOrg(`update connections set status = 'active' where id = $1`, [ids.cUnused]);
  });

  it('allows a repo-only and a board-only project', async () => {
    const repoOnly = await insertProject('repo-only');
    const boardOnly = await insertProject('board-only');
    const cRepo = await insertConnection('c-repo-only', repoOnly);
    const cBoard = await insertConnection('c-board-only', boardOnly);
    await inOrg(`update projects set code_connection_id = $2, repo_path = 'acme/solo' where id = $1`, [
      repoOnly,
      cRepo,
    ]);
    await inOrg(`update projects set board_connection_id = $2, board_path = 'acme/board' where id = $1`, [
      boardOnly,
      cBoard,
    ]);
    const rows = await inOrg<{ name: string; code: string | null; board: string | null }>(
      `select name, code_connection_id as code, board_connection_id as board from projects
       where id in ($1, $2) order by name`,
      [repoOnly, boardOnly],
    );
    expect(rows).toEqual([
      { name: 'board-only', code: null, board: cBoard },
      { name: 'repo-only', code: cRepo, board: null },
    ]);
  });

  it("refuses repo_path '' with a code connection set, and a repo_path with no code connection", async () => {
    const withConnectionNoPath = await code(
      inOrg(
        `insert into projects (org_id, name, repo_path, board_path, code_connection_id, board_connection_id)
         values ($1, 'bad-1', '', '', $2, null)`,
        [org, ids.cOne],
      ),
    );
    const withPathNoConnection = await code(
      inOrg(
        `insert into projects (org_id, name, repo_path, board_path, code_connection_id, board_connection_id)
         values ($1, 'bad-2', 'acme/x', '', null, null)`,
        [org],
      ),
    );
    const boardPathNoConnection = await code(
      inOrg(
        `insert into projects (org_id, name, repo_path, board_path, code_connection_id, board_connection_id)
         values ($1, 'bad-3', '', 'acme/x', null, null)`,
        [org],
      ),
    );
    expect([withConnectionNoPath, withPathNoConnection, boardPathNoConnection]).toEqual(['23514', '23514', '23514']);
  });

  it("the board-path trigger leaves board_path '' when the board side is null", async () => {
    const p = (
      await inOrg<{ id: string; board_path: string }>(
        `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
         values ($1, 'code-only', 'acme/code-only', $2, null) returning id, board_path`,
        [org, ids.cOne],
      )
    )[0];
    expect(p?.board_path).toBe('');
  });

  it('the board-path trigger still copies repo_path when a board connection is set', async () => {
    const p = (
      await inOrg<{ board_path: string }>(
        `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
         values ($1, 'both', 'acme/both', $2, $2) returning board_path`,
        [org, ids.cOne],
      )
    )[0];
    expect(p?.board_path).toBe('acme/both');
  });

  it('0066 resolve_project ignores a connection the project does not own', async () => {
    const resolve = (path: string, side: string) =>
      inOrg<{ project_id: string }>(`select project_id from resolve_project('fake', $1, $2, $3)`, [
        path === 'acme/one' ? 'c-one' : 'c-shared',
        path,
        side,
      ]);
    expect((await resolve('acme/one', 'code')).map((r) => r.project_id)).toEqual([ids.p1]);
    expect((await resolve('acme/one', 'board')).map((r) => r.project_id)).toEqual([ids.p1]);
    expect(await resolve('acme/three', 'code')).toEqual([]);
    expect(await resolve('acme/four', 'board')).toEqual([]);
  });

  it('0067 fails loudly with an owner-null connection and succeeds once none is left', async () => {
    const sql = await readFile(new URL('../migrations/0067_connection_owner_not_null.sql', import.meta.url), 'utf8');
    const apply = async () => {
      const client = new pg.Client({ connectionString: old.ownerUrl });
      await client.connect();
      try {
        await client.query('begin');
        await client.query("select set_config('app.org_id', $1, true)", [org]);
        await client.query(sql.replaceAll('--> statement-breakpoint', ''));
        await client.query('commit');
      } catch (e) {
        await client.query('rollback');
        throw e;
      } finally {
        await client.end();
      }
    };
    // SET NOT NULL fails (not_null_violation) while an owner-null row is left.
    expect(await code(apply())).toBe('23502');
    // The copy step gives every connection an owner; the shared one goes to p3, the unused one is deleted.
    await inOrg(`update connections set owner_project_id = $2 where id = $1`, [ids.cShared, ids.p3]);
    await inOrg(`delete from connections where id = $1`, [ids.cUnused]);
    await apply();
    const col = await inOrg<{ is_nullable: string }>(
      `select is_nullable from information_schema.columns
       where table_name = 'connections' and column_name = 'owner_project_id'`,
    );
    expect(col).toEqual([{ is_nullable: 'NO' }]);
    expect(await code(insertConnection('c-after-0067', null))).toBe('23502');
  });
});
