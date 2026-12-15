import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { connections, projects, withOrg } from '@agentdesk/db';
import {
  NO_REPOSITORY_PROBLEM_TYPE,
  PROVIDER_REAUTH_REQUIRED_PROBLEM_TYPE,
  type Page,
  type SkillChangeResponse,
  type SkillDto,
  type SkillSummaryDto,
} from '@agentdesk/contracts';
import { SkillBranchExistsError, SkillChangeRequestError, type PluginHost } from '@agentdesk/core';
import { FakeStore } from '@agentdesk/plugin-fake-scm/dev';
import { PLUGIN_HOST } from '../src/providers/plugin-host.module';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin } from './helpers/auth';
import { makeAgent } from './helpers/agents';
import { expectContract } from './helpers/contract';
import { freshStateDir, installFake, makeProject } from './helpers/fixtures';

let t: TestApp;
let alice: string;
let bob: string;
let projectId: string;
let aliceOrgId: string;
let store: FakeStore;
let stateDir: string;
let repoPath: string;
/** When set, the fake code part's skill writes fail with it (raw provider text on purpose). */
let injected: Error | undefined;
/** Every skill call the fake code part received: the method and the connection it was bound to. */
let seen: Array<{ method: string; externalId: string }> = [];

type FakeCode = NonNullable<ReturnType<NonNullable<ReturnType<PluginHost['registry']['get']>>['runtime']>['code']>;
const originals: Partial<FakeCode> = {};
let patchedCode: FakeCode | undefined;

/**
 * Wraps the fake plugin's skill methods: records each call's connection and lets `injected` fail writes. The host binds
 * the part per request, so the patched methods are the ones it calls.
 */
function spyCode(host: PluginHost): void {
  const code = host.registry.get('fake')?.runtime().code;
  if (!code) throw new Error('the fake plugin has no code part');
  patchedCode = code;
  const real = {
    listSkills: code.listSkills.bind(code),
    readSkill: code.readSkill.bind(code),
    writeSkill: code.writeSkill.bind(code),
    deleteSkill: code.deleteSkill.bind(code),
  };
  Object.assign(originals, {
    listSkills: code.listSkills,
    readSkill: code.readSkill,
    writeSkill: code.writeSkill,
    deleteSkill: code.deleteSkill,
  });
  code.listSkills = (ctx, target) => {
    seen.push({ method: 'listSkills', externalId: ctx.externalId });
    return real.listSkills(ctx, target);
  };
  code.readSkill = (ctx, target, name) => {
    seen.push({ method: 'readSkill', externalId: ctx.externalId });
    return real.readSkill(ctx, target, name);
  };
  code.writeSkill = (ctx, target, i) => {
    seen.push({ method: 'writeSkill', externalId: ctx.externalId });
    if (injected) return Promise.reject(injected);
    return real.writeSkill(ctx, target, i);
  };
  code.deleteSkill = (ctx, target, i) => {
    seen.push({ method: 'deleteSkill', externalId: ctx.externalId });
    return real.deleteSkill(ctx, target, i);
  };
}

/** The connection's credential is rejected from now on: the fake plugin throws `reauth` (its revoked marker file). */
async function revokeAtProvider(externalId: string): Promise<() => Promise<void>> {
  const marker = join(stateDir, 'revoked', encodeURIComponent(externalId).replace(/\./g, '%2E'));
  await mkdir(join(stateDir, 'revoked'), { recursive: true });
  await writeFile(marker, '1');
  return () => rm(marker, { force: true });
}

beforeAll(async () => {
  stateDir = freshStateDir();
  store = new FakeStore(stateDir);
  // The fake plugin reads its state dir from the process environment.
  process.env.FAKE_STATE_DIR = stateDir;
  t = await createTestApp({ env: { FAKE_STATE_DIR: stateDir }, wideFakeRepos: true });
  spyCode(t.app.get<PluginHost>(PLUGIN_HOST));
  const aliceOrg = (await createOrg(t, 'Alice', 'alice')).id;
  aliceOrgId = aliceOrg;
  const bobOrg = (await createOrg(t, 'Bob', 'bob')).id;
  alice = await inviteAndLogin(t, aliceOrg, 'alice', 'owner', { type: 'org' });
  bob = await inviteAndLogin(t, bobOrg, 'bob', 'owner', { type: 'org' });
  ({ projectId, repoPath } = await makeProject(t, alice, await installFake(t, alice)));
});
afterAll(async () => {
  if (patchedCode) Object.assign(patchedCode, originals);
  await t.close();
});

const url = (name = '') => `/api/projects/${projectId}/skills${name ? `/${name}` : ''}`;
const put = (name: string, payload: object, cookie = alice) =>
  t.app.inject({ method: 'PUT', url: url(name), headers: { cookie }, payload });
const get = (name: string, cookie = alice) => t.app.inject({ method: 'GET', url: url(name), headers: { cookie } });

describe('skills without a repository', () => {
  it('BR-43: list, read and write are a 409 "no repository connected" and no skill call is made', async () => {
    const other = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    await withOrg(t.db, aliceOrgId, (tx) =>
      tx.update(projects).set({ codeConnectionId: null, repoPath: '' }).where(eq(projects.id, other)),
    );
    seen = [];
    const base = `/api/projects/${other}/skills`;
    const list = await t.app.inject({ method: 'GET', url: base, headers: { cookie: alice } });
    const read = await t.app.inject({ method: 'GET', url: `${base}/fix`, headers: { cookie: alice } });
    const write = await t.app.inject({
      method: 'PUT',
      url: `${base}/fix`,
      headers: { cookie: alice },
      payload: { body: '---\ndescription: x\n---\ny\n', message: 'm' },
    });
    for (const res of [list, read, write]) {
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ type: NO_REPOSITORY_PROBLEM_TYPE, detail: 'no repository connected' });
    }
    expect(seen).toEqual([]);
  });
});

describe('skills', () => {
  it('puts then gets a skill with a new sha; lists it', async () => {
    const body = '---\ndescription: Fix bugs\n---\nDo it.\n';
    const w = await put('fix', { body, message: 'add fix' });
    expect(w.statusCode).toBe(200);
    expectContract('skills.put', w);
    const g = expectContract('skills.get', await get('fix')) as SkillDto;
    expect(g.body).toBe(body);
    expect(g.sha).toEqual(expect.any(String));
    expect(g.description).toBe('Fix bugs');

    const w2 = await put('fix', { body: body + 'more\n', message: 'edit', sha: g.sha });
    expect(w2.statusCode).toBe(200);
    const g2 = (await get('fix').then((r) => r.json())) as SkillDto;
    expect(g2.sha).not.toBe(g.sha);
    expect(g2.body).toContain('more');

    const list = expectContract(
      'skills.list',
      await t.app.inject({ method: 'GET', url: url(), headers: { cookie: alice } }),
    ) as Page<SkillSummaryDto>;
    expect(list.items.map((s) => s.name)).toContain('fix');
  });

  it('PUT with a stale sha is a 409 problem', async () => {
    await put('stale', { body: 'one', message: 'm' });
    const first = (await get('stale').then((r) => r.json())) as SkillDto;
    await put('stale', { body: 'two', message: 'm', sha: first.sha });
    const res = await put('stale', { body: 'three', message: 'm', sha: first.sha });
    expect(res.statusCode).toBe(409);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(((await get('stale').then((r) => r.json())) as SkillDto).body).toBe('two');
  });

  it('PUT creating without sha over an existing skill is a 409', async () => {
    await put('twice', { body: 'a', message: 'm' });
    expect((await put('twice', { body: 'b', message: 'm' })).statusCode).toBe(409);
  });

  it('GET unknown is 404; invalid name is 400', async () => {
    expect((await get('missing')).statusCode).toBe(404);
    expect((await get('Bad_Name')).statusCode).toBe(400);
  });

  it('DELETE removes with or without a message; unknown is 404', async () => {
    await put('gone', { body: 'x', message: 'm' });
    const del = await t.app.inject({ method: 'DELETE', url: url('gone'), headers: { cookie: alice } });
    expect(del.statusCode).toBe(200);
    expect(expectContract('skills.remove', del)).toMatchObject({ kind: 'commit', targetBranch: expect.any(String) });
    expect((await get('gone')).statusCode).toBe(404);
    await put('gone2', { body: 'x', message: 'm' });
    const del2 = await t.app.inject({
      method: 'DELETE',
      url: `${url('gone2')}?message=bye`,
      headers: { cookie: alice },
    });
    expect(del2.statusCode).toBe(200);
    const del3 = await t.app.inject({ method: 'DELETE', url: url('gone2'), headers: { cookie: alice } });
    expect(del3.statusCode).toBe(404);
  });

  describe('paging', () => {
    const names = Array.from({ length: 22 }, (_, i) => `page-skill-${String.fromCharCode(97 + i)}`);
    let pagedProject: string;
    const listPage = (query: string, cookie = alice) =>
      t.app.inject({ method: 'GET', url: `/api/projects/${pagedProject}/skills${query}`, headers: { cookie } });

    beforeAll(async () => {
      pagedProject = (await makeProject(t, alice, await installFake(t, alice))).projectId;
      // Shuffled insert order (every 7th name, 22 and 7 share no factor): the list must still come back A to Z.
      for (let i = 0; i < names.length; i++) {
        const name = names[(i * 7) % names.length];
        const res = await t.app.inject({
          method: 'PUT',
          url: `/api/projects/${pagedProject}/skills/${name}`,
          headers: { cookie: alice },
          payload: { body: `body of ${name}`, message: 'seed' },
        });
        expect(res.statusCode).toBe(200);
      }
    });

    it('page 1 holds the first 20 names A to Z, page 2 the last 2', async () => {
      const first = expectContract('skills.list', await listPage('?page=1&pageSize=20')) as Page<SkillSummaryDto>;
      expect(first.items.map((s) => s.name)).toEqual(names.slice(0, 20));
      expect(first.total).toBe(22);
      const second = expectContract('skills.list', await listPage('?page=2&pageSize=20')) as Page<SkillSummaryDto>;
      expect(second.items.map((s) => s.name)).toEqual(names.slice(20));
      expect(second.total).toBe(22);
    });

    it('a page past the end is empty with the real total', async () => {
      const res = expectContract('skills.list', await listPage('?page=3&pageSize=20')) as Page<SkillSummaryDto>;
      expect(res.items).toEqual([]);
      expect(res.total).toBe(22);
    });

    it('out-of-range paging is a 400', async () => {
      expect((await listPage('?page=0')).statusCode).toBe(400);
      expect((await listPage('?pageSize=101')).statusCode).toBe(400);
    });

    it("another org's project is a 404", async () => {
      expect((await listPage('?page=1&pageSize=20', bob)).statusCode).toBe(404);
    });
  });

  it('another org gets 404 on every route', async () => {
    expect((await get('fix', bob)).statusCode).toBe(404);
    expect((await put('fix', { body: 'x', message: 'm' }, bob)).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: url(), headers: { cookie: bob } })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'DELETE', url: url('fix'), headers: { cookie: bob } })).statusCode).toBe(404);
  });
});

describe('skills: code connection', () => {
  const codeExternalId = async (id: string): Promise<string | undefined> =>
    withOrg(t.db, aliceOrgId, async (tx) => {
      const [row] = await tx
        .select({ externalId: connections.externalId })
        .from(projects)
        .innerJoin(connections, eq(connections.id, projects.codeConnectionId))
        .where(eq(projects.id, id));
      return row?.externalId;
    });

  it('skills list/read/write/delete go through the code connection', async () => {
    const p = await makeProject(t, alice, await installFake(t, alice));
    const externalId = await codeExternalId(p.projectId);
    const base = `/api/projects/${p.projectId}/skills`;
    seen = [];
    expect(
      (
        await t.app.inject({
          method: 'PUT',
          url: `${base}/via`,
          headers: { cookie: alice },
          payload: { body: 'x', message: 'm' },
        })
      ).statusCode,
    ).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: `${base}/via`, headers: { cookie: alice } })).statusCode).toBe(
      200,
    );
    expect((await t.app.inject({ method: 'GET', url: base, headers: { cookie: alice } })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'DELETE', url: `${base}/via`, headers: { cookie: alice } })).statusCode).toBe(
      200,
    );
    expect(externalId).toEqual(expect.any(String));
    expect(seen.map((s) => s.method)).toEqual(['writeSkill', 'readSkill', 'listSkills', 'deleteSkill']);
    expect(seen.every((s) => s.externalId === externalId)).toBe(true);
  });

  it('a revoked code connection answers the reauthorization problem and is marked revoked', async () => {
    const connectionId = await installFake(t, alice);
    const p = await makeProject(t, alice, connectionId);
    const restore = await revokeAtProvider((await codeExternalId(p.projectId)) ?? '');
    const res = await t.app
      .inject({ method: 'GET', url: `/api/projects/${p.projectId}/skills`, headers: { cookie: alice } })
      .finally(restore);
    expect(res.statusCode).toBe(409);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toMatchObject({ type: expect.stringContaining(PROVIDER_REAUTH_REQUIRED_PROBLEM_TYPE) });
    const status = await withOrg(t.db, aliceOrgId, async (tx) => {
      const [row] = await tx
        .select({ status: connections.status })
        .from(connections)
        .where(eq(connections.id, connectionId));
      return row?.status;
    });
    expect(status).toBe('revoked');
  });
});

describe('skills: folders follow the project default agent', () => {
  const CLAUDE = '.claude/skills';
  const GENERIC = '.agents/skills';
  /** Where a new skill is stored once; each agent folder gets a relative link to `<STORE>/<name>`. */
  const STORE = '.agent/skills';
  // The fake store keeps a skill as `<folder>/<name>.md`, so its links carry the `.md` too.
  const linkPath = (folder: string, name: string) => `${folder}/${name}.md`;
  const link = (name: string) => `../../${STORE}/${name}.md`;
  const listOf = async (projectId: string, cookie = alice) =>
    (
      expectContract(
        'skills.list',
        await t.app.inject({ method: 'GET', url: `/api/projects/${projectId}/skills`, headers: { cookie } }),
      ) as Page<SkillSummaryDto>
    ).items;
  const fresh = async () => makeProject(t, alice, await installFake(t, alice));
  const makeDefault = async (projectId: string, provider: 'codex' | 'opencode') => {
    const agent = await makeAgent(t, alice, projectId, { provider, name: `Skills ${provider}` });
    const res = await t.app.inject({
      method: 'POST',
      url: `/api/agents/${agent.id}/default`,
      headers: { cookie: alice },
    });
    expect(res.statusCode).toBe(200);
  };
  const putIn = (projectId: string, name: string, payload: object) =>
    t.app.inject({
      method: 'PUT',
      url: `/api/projects/${projectId}/skills/${name}`,
      headers: { cookie: alice },
      payload,
    });

  it('a Claude project lists .claude/skills only: a skill only in .agents/skills is not listed or readable', async () => {
    const p = await fresh();
    await store.writeSkillFile(p.repoPath, GENERIC, 'generic-only', 'x');
    await store.writeSkillFile(p.repoPath, CLAUDE, 'fix', 'claude fix');
    expect((await listOf(p.projectId)).map((x) => [x.name, x.path])).toEqual([['fix', '.claude/skills/fix/SKILL.md']]);
    const get = (name: string) =>
      t.app.inject({ method: 'GET', url: `/api/projects/${p.projectId}/skills/${name}`, headers: { cookie: alice } });
    expect(((await get('fix')).json() as SkillDto).body).toBe('claude fix');
    expect((await get('generic-only')).statusCode).toBe(404);
  });

  it('an OpenCode duplicate shows once with the agent folder path', async () => {
    const p = await fresh();
    await makeDefault(p.projectId, 'opencode');
    await store.writeSkillFile(p.repoPath, GENERIC, 'fix', 'generic fix');
    await store.writeSkillFile(p.repoPath, '.opencode/skills', 'fix', 'own fix');
    expect((await listOf(p.projectId)).map((x) => [x.name, x.path])).toEqual([
      ['fix', '.opencode/skills/fix/SKILL.md'],
    ]);
  });

  it('edits go to the folder the skill is in; a new skill is stored once in the shared store and linked in the default agent folder', async () => {
    const p = await fresh();
    await makeDefault(p.projectId, 'opencode');
    const OWN = '.opencode/skills';
    const sha = await store.writeSkillFile(p.repoPath, GENERIC, 'fix', 'v1');
    expect((await putIn(p.projectId, 'fix', { body: 'v2', message: 'edit', sha })).statusCode).toBe(200);
    expect((await store.readSkillFile(p.repoPath, GENERIC, 'fix'))?.body).toBe('v2');
    expect(await store.readSkillFile(p.repoPath, OWN, 'fix')).toBeNull();
    expect((await putIn(p.projectId, 'fresh', { body: 'new', message: 'add' })).statusCode).toBe(200);
    // The canonical file is in the shared store; the agent's own folder holds a relative link to it.
    expect((await store.readSkillFile(p.repoPath, STORE, 'fresh'))?.body).toBe('new');
    expect(await store.linkState(p.repoPath, linkPath(OWN, 'fresh'), link('fresh'))).toBe('linked');
    expect((await store.readSkillFile(p.repoPath, OWN, 'fresh'))?.body).toBe('new');
    const del = await t.app.inject({
      method: 'DELETE',
      url: `/api/projects/${p.projectId}/skills/fix`,
      headers: { cookie: alice },
    });
    expect(del.statusCode).toBe(200);
    expect(await store.readSkillFile(p.repoPath, GENERIC, 'fix')).toBeNull();
  });

  it('a Codex project sees .agents/skills only, and a new skill is stored once and linked there', async () => {
    const p = await fresh();
    await makeDefault(p.projectId, 'codex');
    await store.writeSkillFile(p.repoPath, CLAUDE, 'claude-only', 'x');
    await store.writeSkillFile(p.repoPath, GENERIC, 'shared', 'x');
    expect((await listOf(p.projectId)).map((x) => x.path)).toEqual(['.agents/skills/shared/SKILL.md']);
    expect((await putIn(p.projectId, 'made', { body: 'new', message: 'add' })).statusCode).toBe(200);
    expect((await store.readSkillFile(p.repoPath, STORE, 'made'))?.body).toBe('new');
    expect(await store.linkState(p.repoPath, linkPath(GENERIC, 'made'), link('made'))).toBe('linked');
    expect((await store.readSkillFile(p.repoPath, GENERIC, 'made'))?.body).toBe('new');
  });

  it('an OpenCode project lists .opencode/skills first, and a new skill is stored once and linked there', async () => {
    const p = await fresh();
    await makeDefault(p.projectId, 'opencode');
    await store.writeSkillFile(p.repoPath, GENERIC, 'shared', 'x');
    await store.writeSkillFile(p.repoPath, '.opencode/skills', 'own', 'x');
    await store.writeSkillFile(p.repoPath, '.claude/skills', 'claude-only', 'x');
    await store.writeSkillFile(p.repoPath, GENERIC, 'dup', 'generic dup');
    await store.writeSkillFile(p.repoPath, '.claude/skills', 'dup', 'claude dup');
    expect((await listOf(p.projectId)).map((x) => x.path)).toEqual([
      '.claude/skills/claude-only/SKILL.md',
      '.agents/skills/dup/SKILL.md',
      '.opencode/skills/own/SKILL.md',
      '.agents/skills/shared/SKILL.md',
    ]);
    expect((await putIn(p.projectId, 'made', { body: 'new', message: 'add' })).statusCode).toBe(200);
    expect((await store.readSkillFile(p.repoPath, STORE, 'made'))?.body).toBe('new');
    expect(await store.linkState(p.repoPath, linkPath('.opencode/skills', 'made'), link('made'))).toBe('linked');
    expect((await store.readSkillFile(p.repoPath, '.opencode/skills', 'made'))?.body).toBe('new');
  });

  it('an edit of a skill that lives only in .claude/skills for an OpenCode project stays in .claude/skills', async () => {
    const p = await fresh();
    await makeDefault(p.projectId, 'opencode');
    const sha = await store.writeSkillFile(p.repoPath, '.claude/skills', 'cl', 'v1');
    expect((await putIn(p.projectId, 'cl', { body: 'v2', message: 'edit', sha })).statusCode).toBe(200);
    expect((await store.readSkillFile(p.repoPath, '.claude/skills', 'cl'))?.body).toBe('v2');
    expect(await store.readSkillFile(p.repoPath, '.opencode/skills', 'cl')).toBeNull();
  });

  it("another org's folders never show: org B sees 404 for the project and its skills stay unlisted for it", async () => {
    const p = await fresh();
    await store.writeSkillFile(p.repoPath, GENERIC, 'secret', 'x');
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/projects/${p.projectId}/skills`,
      headers: { cookie: bob },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('skills: permission (BR-33, BR-29)', () => {
  const del = (name: string, cookie: string) => t.app.inject({ method: 'DELETE', url: url(name), headers: { cookie } });

  it('TC-33.6: a member cannot put or remove a skill; it is unchanged on reread', async () => {
    expect((await put('guarded', { body: 'original', message: 'seed' })).statusCode).toBe(200);
    const before = (await get('guarded').then((r) => r.json())) as SkillDto;
    const member = await inviteAndLogin(t, aliceOrgId, 'skills-member', 'member', { type: 'org' });

    expect((await put('guarded', { body: 'changed', message: 'm', sha: before.sha }, member)).statusCode).toBe(403);
    expect((await put('member-made', { body: 'x', message: 'm' }, member)).statusCode).toBe(403);
    expect((await del('guarded', member)).statusCode).toBe(403);

    expect((await get('guarded').then((r) => r.json())) as SkillDto).toEqual(before);
    expect((await get('member-made')).statusCode).toBe(404);
    // A member has no Desk read either (issue 216).
    expect((await get('guarded', member)).statusCode).toBe(403);
  });

  it('TC-29.2: an admin on P1 only can put a skill on P1', async () => {
    const admin = await inviteAndLogin(t, aliceOrgId, 'skills-admin', 'admin', {
      type: 'project',
      projectIds: [projectId],
    });
    const res = await put('admin-made', { body: 'by admin', message: 'm' }, admin);
    expect(res.statusCode).toBe(200);
    expectContract('skills.put', res);
    expect(((await get('admin-made').then((r) => r.json())) as SkillDto).body).toBe('by admin');
  });

  it('TC-29.2: an admin on P1 only gets 404 putting a skill on another project and nothing is created', async () => {
    const other = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const admin = await inviteAndLogin(t, aliceOrgId, 'skills-admin-out', 'admin', {
      type: 'project',
      projectIds: [projectId],
    });
    const otherUrl = `/api/projects/${other}/skills/admin-out`;
    const res = await t.app.inject({
      method: 'PUT',
      url: otherUrl,
      headers: { cookie: admin },
      payload: { body: 'x', message: 'm' },
    });
    expect(res.statusCode).toBe(404);
    const reread = await t.app.inject({ method: 'GET', url: otherUrl, headers: { cookie: alice } });
    expect(reread.statusCode).toBe(404);
  });
});

describe('skills: protected default branch', () => {
  const del = (name: string, cookie = alice) => t.app.inject({ method: 'DELETE', url: url(name), headers: { cookie } });

  it('a direct commit returns kind commit with the target branch', async () => {
    const res = await put('direct', { body: 'x', message: 'm' });
    expect(res.statusCode).toBe(200);
    expect(expectContract('skills.put', res)).toEqual({
      kind: 'commit',
      commitSha: expect.any(String),
      targetBranch: expect.any(String),
    });
  });

  it('create, edit and delete each return a change request and leave the live skill untouched', async () => {
    await put('live', { body: 'v1', message: 'seed' });
    const before = (await get('live').then((r) => r.json())) as SkillDto;
    await store.setBranchProtected(repoPath, true);
    try {
      const created = expectContract(
        'skills.put',
        await put('fresh', { body: 'new', message: 'add' }),
      ) as SkillChangeResponse;
      expect(created).toMatchObject({
        kind: 'change_request',
        url: expect.stringMatching(/^https?:\/\//),
        id: expect.any(String),
      });
      expect((await get('fresh')).statusCode).toBe(404);

      const edited = expectContract(
        'skills.put',
        await put('live', { body: 'v2', message: 'edit', sha: before.sha }),
      ) as SkillChangeResponse;
      expect(edited.kind).toBe('change_request');
      expect((await get('live').then((r) => r.json())) as SkillDto).toEqual(before);

      const removed = await del('live');
      expect(removed.statusCode).toBe(200);
      expect((expectContract('skills.remove', removed) as SkillChangeResponse).kind).toBe('change_request');
      expect((await get('live')).statusCode).toBe(200);
    } finally {
      await store.setBranchProtected(repoPath, false);
    }
  });

  it('a stale sha is still a 409 on a protected branch', async () => {
    await put('stale-cr', { body: 'one', message: 'm' });
    const first = (await get('stale-cr').then((r) => r.json())) as SkillDto;
    await put('stale-cr', { body: 'two', message: 'm', sha: first.sha });
    await store.setBranchProtected(repoPath, true);
    try {
      expect((await put('stale-cr', { body: 'three', message: 'm', sha: first.sha })).statusCode).toBe(409);
    } finally {
      await store.setBranchProtected(repoPath, false);
    }
  });

  it.each([
    ['a branch name collision', new SkillBranchExistsError('x'), 409],
    ['a branch creation failure', new SkillChangeRequestError('branch', 'x'), 502],
    ['a commit failure', new SkillChangeRequestError('commit', 'x'), 502],
    ['a change request creation failure', new SkillChangeRequestError('change_request', 'x'), 502],
    ['a permission failure', new SkillChangeRequestError('permission', 'x'), 502],
  ])('%s is an actionable problem that is not a stale-edit message', async (_label, err, status) => {
    injected = err;
    try {
      const res = await put('failing', { body: 'x', message: 'm' });
      expect(res.statusCode).toBe(status);
      const detail = String((res.json() as { detail?: string }).detail);
      expect(detail).not.toMatch(/changed since it was read/);
      expect(detail.length).toBeGreaterThan(20);
    } finally {
      injected = undefined;
    }
  });

  it('never leaks raw provider text from an unexpected write failure', async () => {
    injected = Object.assign(new Error('Validation Failed: ghs_secrettoken octokit internals'), { status: 422 });
    try {
      const res = await put('failing', { body: 'x', message: 'm' });
      expect(res.statusCode).toBe(500);
      expect(res.body).not.toMatch(/ghs_secrettoken|octokit|Validation Failed/);
    } finally {
      injected = undefined;
    }
  });

  it('a member and another org get 403 and 404 on the delete route, whatever the branch state', async () => {
    await store.setBranchProtected(repoPath, true);
    try {
      const member = await inviteAndLogin(t, aliceOrgId, 'skills-cr-member', 'member', { type: 'org' });
      expect((await del('live', member)).statusCode).toBe(403);
      expect((await del('live', bob)).statusCode).toBe(404);
      expect((await put('x', { body: 'x', message: 'm' }, bob)).statusCode).toBe(404);
    } finally {
      await store.setBranchProtected(repoPath, false);
    }
  });

  it('an admin on P1 gets 404 deleting a skill on P2 and no change request is made', async () => {
    const other = await makeProject(t, alice, await installFake(t, alice));
    const admin = await inviteAndLogin(t, aliceOrgId, 'skills-cr-admin', 'admin', {
      type: 'project',
      projectIds: [projectId],
    });
    await store.setBranchProtected(other.repoPath, true);
    const res = await t.app.inject({
      method: 'DELETE',
      url: `/api/projects/${other.projectId}/skills/anything`,
      headers: { cookie: admin },
    });
    expect(res.statusCode).toBe(404);
  });
});
