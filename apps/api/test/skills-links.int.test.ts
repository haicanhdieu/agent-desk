import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  skillLinkTarget as contractLinkTarget,
  type CreateSkillLinksResponse,
  type SkillLinksResponse,
} from '@agentdesk/contracts';
import { FakeStore } from '@agentdesk/plugin-fake-scm/dev';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin } from './helpers/auth';
import { makeAgent } from './helpers/agents';
import { expectContract } from './helpers/contract';
import { freshStateDir, installFake, makeProject } from './helpers/fixtures';

// Skills live once in `.agent/skills`; each configured agent gets a symlink in the folder its CLI loads. The Skills page
// reads the link state per agent and creates the missing ones. Access: `skill:read` / `skill:update` at project level.

const CLAUDE = '.claude/skills';
const CODEX = '.agents/skills';
const OPENCODE = '.opencode/skills';
const SHARED = '.agent/skills';

let t: TestApp;
let alice: string;
let bob: string;
let aliceOrgId: string;
let store: FakeStore;

beforeAll(async () => {
  const stateDir = freshStateDir();
  store = new FakeStore(stateDir);
  process.env.FAKE_STATE_DIR = stateDir;
  t = await createTestApp({ env: { FAKE_STATE_DIR: stateDir }, wideFakeRepos: true });
  aliceOrgId = (await createOrg(t, 'Alice', 'alice')).id;
  const bobOrg = (await createOrg(t, 'Bob', 'bob')).id;
  alice = await inviteAndLogin(t, aliceOrgId, 'alice', 'owner', { type: 'org' });
  bob = await inviteAndLogin(t, bobOrg, 'bob', 'owner', { type: 'org' });
});
afterAll(async () => {
  await t.close();
});

const fresh = async () => makeProject(t, alice, await installFake(t, alice));
const addAgent = (projectId: string, provider: 'claude' | 'codex' | 'opencode', name: string) =>
  makeAgent(t, alice, projectId, { provider, name });
const send = (
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  projectId: string,
  path: string,
  who = alice,
  payload?: object,
) =>
  t.app.inject({
    method,
    url: `/api/projects/${projectId}/${path}`,
    headers: { cookie: who },
    ...(payload === undefined ? {} : { payload }),
  });
const putSkill = (projectId: string, name: string, who = alice) =>
  send('PUT', projectId, `skills/${name}`, who, {
    body: `---\ndescription: ${name}\n---\nBody\n`,
    message: `add ${name}`,
  });
const links = async (projectId: string, who = alice): Promise<SkillLinksResponse> =>
  expectContract('skills.links', await send('GET', projectId, 'skill-links', who)) as SkillLinksResponse;
/** The Claude agent every test project starts with. */
const defaultAgent = async (projectId: string) => {
  const found = (await links(projectId)).agents.find((a) => a.name === 'Claude');
  if (!found) throw new Error('the project has no default Claude agent');
  return { id: found.agentId };
};
const repair = async (projectId: string, agentId: string): Promise<CreateSkillLinksResponse> =>
  expectContract(
    'skills.createLinks',
    await send('POST', projectId, 'skill-links', alice, { agentId }),
  ) as CreateSkillLinksResponse;

describe('skill symlinks: create', () => {
  it('one new skill is stored once and readable through the native folder of every configured agent', async () => {
    const p = await fresh();
    await addAgent(p.projectId, 'claude', 'Claude one');
    await addAgent(p.projectId, 'codex', 'Codex one');
    await addAgent(p.projectId, 'opencode', 'Open one');
    expect((await putSkill(p.projectId, 'fix')).statusCode).toBe(200);
    for (const folder of [SHARED, CLAUDE, CODEX, OPENCODE]) {
      expect((await store.readSkillFile(p.repoPath, folder, 'fix'))?.body).toContain('Body');
    }
    // Only the shared copy is a file: the other folders hold links.
    expect(await store.linkState(p.repoPath, `${CLAUDE}/fix.md`, `${contractLinkTarget(CLAUDE, 'fix')}.md`)).toBe(
      'linked',
    );
    const listed = (await send('GET', p.projectId, 'skills').then((r) => r.json())) as { items: { path: string }[] };
    expect(listed.items.map((s) => s.path)).toEqual([`${SHARED}/fix/SKILL.md`]);
  });

  it('a new skill is one file in .agent/skills and a link in the folder of every configured agent, none missing', async () => {
    const p = await fresh();
    await addAgent(p.projectId, 'codex', 'Codex all');
    await addAgent(p.projectId, 'opencode', 'Open all');
    expect((await putSkill(p.projectId, 'every')).statusCode).toBe(200);
    expect(await store.listSkillNames(p.repoPath, SHARED)).toEqual(['every']);
    for (const folder of [CLAUDE, CODEX, OPENCODE]) {
      expect(await store.linkState(p.repoPath, `${folder}/every.md`, `${contractLinkTarget(folder, 'every')}.md`)).toBe(
        'linked',
      );
    }
  });

  it('agents that share a provider folder get one link, and an edit changes only the shared file', async () => {
    const p = await fresh();
    await addAgent(p.projectId, 'claude', 'Claude A');
    await addAgent(p.projectId, 'claude', 'Claude B');
    await putSkill(p.projectId, 'fix');
    const state = await links(p.projectId);
    expect(state.agents.map((a) => [a.name, a.folder, a.state])).toEqual([
      ['Claude', CLAUDE, 'linked'],
      ['Claude A', CLAUDE, 'linked'],
      ['Claude B', CLAUDE, 'linked'],
    ]);
    const before = (await send('GET', p.projectId, 'skills/fix').then((r) => r.json())) as { sha: string };
    const edit = await send('PUT', p.projectId, 'skills/fix', alice, { body: 'v2', message: 'edit', sha: before.sha });
    expect(edit.statusCode).toBe(200);
    expect((await store.readSkillFile(p.repoPath, CLAUDE, 'fix'))?.body).toBe('v2');
    expect((await store.readSkillFile(p.repoPath, SHARED, 'fix'))?.body).toBe('v2');
  });

  it('a create stops with 409 and writes nothing when a link path is already taken by a file', async () => {
    const p = await fresh();
    await store.writeSkillFile(p.repoPath, CLAUDE, 'fix', 'legacy copy');
    expect((await putSkill(p.projectId, 'fix')).statusCode).toBe(409);
    expect(await store.readSkillFile(p.repoPath, SHARED, 'fix')).toBeNull();
    expect((await store.readSkillFile(p.repoPath, CLAUDE, 'fix'))?.body).toBe('legacy copy');
  });

  it('a skill that predates the shared store stays listed, readable and unchanged', async () => {
    const p = await fresh();
    await store.writeSkillFile(p.repoPath, CLAUDE, 'old', 'legacy body');
    await putSkill(p.projectId, 'newer');
    const listed = (await send('GET', p.projectId, 'skills').then((r) => r.json())) as { items: { path: string }[] };
    expect(listed.items.map((s) => s.path)).toEqual([`${SHARED}/newer/SKILL.md`, `${CLAUDE}/old/SKILL.md`]);
    expect((await send('GET', p.projectId, 'skills/old').then((r) => r.json())) as { body: string }).toMatchObject({
      body: 'legacy body',
    });
    expect((await links(p.projectId)).skillCount).toBe(1); // only shared skills are linkable
  });

  it('delete removes the shared skill and its links, and leaves unrelated files alone', async () => {
    const p = await fresh();
    await addAgent(p.projectId, 'codex', 'Codex');
    await putSkill(p.projectId, 'gone');
    await store.writeSkillFile(p.repoPath, CODEX, 'keep', 'unrelated');
    expect((await send('DELETE', p.projectId, 'skills/gone')).statusCode).toBe(200);
    expect((await send('GET', p.projectId, 'skills/gone')).statusCode).toBe(404);
    expect(await store.readSkillFile(p.repoPath, CLAUDE, 'gone')).toBeNull();
    expect(await store.readSkillFile(p.repoPath, CODEX, 'gone')).toBeNull();
    expect((await store.readSkillFile(p.repoPath, CODEX, 'keep'))?.body).toBe('unrelated');
  });

  it('delete also removes the link in the folder of an agent that was removed after the skill was linked', async () => {
    const p = await fresh();
    const codex = await addAgent(p.projectId, 'codex', 'Codex');
    await putSkill(p.projectId, 'stale');
    expect(await store.readSkillFile(p.repoPath, CODEX, 'stale')).not.toBeNull();
    const removed = await t.app.inject({
      method: 'DELETE',
      url: `/api/agents/${codex.id}`,
      headers: { cookie: alice },
    });
    expect(removed.statusCode, removed.body).toBe(204);
    const linkAt = (folder: string) =>
      store.linkState(p.repoPath, `${folder}/stale.md`, `${contractLinkTarget(folder, 'stale')}.md`);
    expect(await linkAt(CODEX)).toBe('linked');
    expect((await send('DELETE', p.projectId, 'skills/stale')).statusCode).toBe(200);
    // A dangling link reads as absent through readSkillFile, so look at the link itself.
    expect(await linkAt(CODEX)).toBe('missing');
    expect(await linkAt(CLAUDE)).toBe('missing');
  });
});

describe('skill symlinks: detect and repair', () => {
  it('a project with no shared skill shows no action: skillCount 0 and nothing to create', async () => {
    const p = await fresh();
    const agent = await defaultAgent(p.projectId);
    const state = await links(p.projectId);
    expect(state.skillCount).toBe(0);
    expect(state.agents).toEqual([
      expect.objectContaining({ agentId: agent.id, state: 'linked', missing: [], conflicts: [] }),
    ]);
    expect(await repair(p.projectId, agent.id)).toEqual({ change: null, created: [], conflicts: [] });
  });

  it('an agent added later has missing links; repair creates only those and the page then reads linked', async () => {
    const p = await fresh();
    const first = await defaultAgent(p.projectId);
    await putSkill(p.projectId, 'fix');
    await putSkill(p.projectId, 'lint');
    const later = await addAgent(p.projectId, 'opencode', 'Open later');

    const before = await links(p.projectId);
    expect(before.skillCount).toBe(2);
    expect(before.agents.find((a) => a.agentId === first.id)).toMatchObject({ state: 'linked', missing: [] });
    expect(before.agents.find((a) => a.agentId === later.id)).toMatchObject({
      name: 'Open later',
      provider: 'opencode',
      folder: OPENCODE,
      state: 'missing',
      missing: ['fix', 'lint'],
    });

    const done = await repair(p.projectId, later.id);
    expect(done.created).toEqual([`${OPENCODE}/fix`, `${OPENCODE}/lint`]);
    expect(done.change).toMatchObject({ kind: 'commit' });
    const after = await links(p.projectId);
    expect(after.agents.every((a) => a.state === 'linked')).toBe(true);
    expect((await store.readSkillFile(p.repoPath, OPENCODE, 'fix'))?.body).toContain('Body');

    // A second repair finds nothing missing and changes nothing.
    expect(await repair(p.projectId, later.id)).toEqual({ change: null, created: [], conflicts: [] });
  });

  it('a taken path is a conflict: reported, never overwritten, and the free ones are still created', async () => {
    const p = await fresh();
    await putSkill(p.projectId, 'fix');
    await putSkill(p.projectId, 'lint');
    const later = await addAgent(p.projectId, 'codex', 'Codex later');
    await store.writeSkillFile(p.repoPath, CODEX, 'fix', 'someone else');

    const before = await links(p.projectId);
    expect(before.agents.find((a) => a.agentId === later.id)).toMatchObject({
      state: 'conflict',
      conflicts: [`${CODEX}/fix`],
      missing: ['lint'],
    });
    const done = await repair(p.projectId, later.id);
    expect(done.created).toEqual([`${CODEX}/lint`]);
    expect(done.conflicts).toEqual([`${CODEX}/fix`]);
    expect((await store.readSkillFile(p.repoPath, CODEX, 'fix'))?.body).toBe('someone else');
    expect((await links(p.projectId)).agents.find((a) => a.agentId === later.id)).toMatchObject({ state: 'conflict' });
  });

  it('on a protected branch the repair is a change request, and the links are still missing until it merges', async () => {
    const p = await fresh();
    await putSkill(p.projectId, 'fix');
    const later = await addAgent(p.projectId, 'codex', 'Codex later');
    await store.setBranchProtected(p.repoPath, true);
    const done = await repair(p.projectId, later.id);
    expect(done.change).toMatchObject({ kind: 'change_request', id: expect.any(String) });
    expect((await links(p.projectId)).agents.find((a) => a.agentId === later.id)).toMatchObject({ state: 'missing' });
  });
});

describe('skill symlinks: access', () => {
  it('a member is 403 on both routes, before any id lookup; another org is 404', async () => {
    const p = await fresh();
    const agent = await defaultAgent(p.projectId);
    const member = await inviteAndLogin(t, aliceOrgId, 'links-member', 'member', { type: 'org' });
    expect((await send('GET', p.projectId, 'skill-links', member)).statusCode).toBe(403);
    expect((await send('POST', p.projectId, 'skill-links', member, { agentId: agent.id })).statusCode).toBe(403);
    expect((await send('POST', p.projectId, 'skill-links', member, { agentId: 'nope' })).statusCode).toBe(403);
    expect((await send('GET', p.projectId, 'skill-links', bob)).statusCode).toBe(404);
    expect((await send('POST', p.projectId, 'skill-links', bob, { agentId: agent.id })).statusCode).toBe(404);
  });

  it('an admin on P1 only: allowed on P1, 404 on P2 (nothing created), and cannot use an agent of another project', async () => {
    const p1 = await fresh();
    const p2 = await fresh();
    const a1 = await addAgent(p1.projectId, 'claude', 'Claude 1');
    const a2 = await addAgent(p2.projectId, 'claude', 'Claude 2');
    await putSkill(p2.projectId, 'fix');
    await addAgent(p2.projectId, 'codex', 'Codex 2');
    const admin = await inviteAndLogin(t, aliceOrgId, 'links-admin', 'admin', {
      type: 'project',
      projectIds: [p1.projectId],
    });
    expect((await send('GET', p1.projectId, 'skill-links', admin)).statusCode).toBe(200);
    expect((await send('POST', p1.projectId, 'skill-links', admin, { agentId: a1.id })).statusCode).toBe(201);
    expect((await send('GET', p2.projectId, 'skill-links', admin)).statusCode).toBe(404);
    expect((await send('POST', p2.projectId, 'skill-links', admin, { agentId: a2.id })).statusCode).toBe(404);
    // An agent id of another project is not found in this one.
    expect((await send('POST', p1.projectId, 'skill-links', admin, { agentId: a2.id })).statusCode).toBe(404);
    expect(await store.readSkillFile(p2.repoPath, CODEX, 'fix')).toBeNull();
  });
});
