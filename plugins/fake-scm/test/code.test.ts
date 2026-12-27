import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodePart, ConnectionContext, RepoTarget } from '@agentdesk/plugin-sdk';
import { createCodePart } from '../src/code';
import { FakeStore } from '../src/store';
import { createWebhookPart } from '../src/webhook';

let t = Date.parse('2026-11-12T10:00:00Z');
const now = () => new Date((t += 1000));
const ORIGIN = 'http://localhost:3000';
const ctx: ConnectionContext = { connectionId: 'c1', externalId: 'fake-org-a', config: {}, credential: {} };
const target: RepoTarget = { repoPath: 'dev/demo', skillFolders: ['.claude/skills'] };
let dir: string;
let store: FakeStore;
let code: CodePart;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fake-code-'));
  store = new FakeStore(dir, now);
  code = createCodePart(store, { now, publicOrigin: ORIGIN });
});

const sha = (r: Awaited<ReturnType<CodePart['writeSkill']>>): string => (r.kind === 'commit' ? r.commitSha : '');

describe('fake code part: repos and identity', () => {
  it('lists the demo repos and mints a short-lived token', async () => {
    expect((await code.listRepos(ctx)).map((r) => [r.repoPath, r.private, r.defaultBranch])).toEqual([
      ['dev/demo', false, 'main'],
      ['dev/demo-2', false, 'main'],
      ['dev/demo-3', false, 'main'],
    ]);
    const tok = await code.mintWorkspaceToken(ctx, { repoPath: 'dev/demo' });
    expect(Date.parse(tok.expiresAt)).toBeGreaterThan(now().getTime());
    expect(await code.repoUrl(ctx, { repoPath: 'dev/demo' })).toBe('https://fake.invalid/dev/demo.git');
    expect(await code.fileUrlBase(ctx, { repoPath: 'dev/demo', ref: 'main' })).toBe(
      'https://fake.invalid/dev/demo/-/blob/main/',
    );
    expect(code.gitCredentialUsername()).toBe('x-access-token');
    expect(code.cliTokenEnvName()).toBe('GH_TOKEN');
    expect(code.cliName()).toBe('gh');
    expect(code.runnerTools).toEqual([]);
  });

  it("mintWorkspaceToken records the connection's identity", async () => {
    await code.mintWorkspaceToken({ ...ctx, connectionId: 'c-7', credential: { identity: 'app-12345' } }, target);
    await code.mintWorkspaceToken({ ...ctx, connectionId: 'c-8', credential: { identity: 'app-99' } }, target);
    expect(await store.mints()).toEqual([
      { connectionId: 'c-7', identity: 'app-12345' },
      { connectionId: 'c-8', identity: 'app-99' },
    ]);
  });

  it('checks out a change request by number and an issue at the default branch', () => {
    expect(code.checkoutRef({ kind: 'pr', ref: '#7' })).toBe('refs/pull/7/head');
    expect(code.checkoutRef({ kind: 'issue', ref: '#7' })).toBe('main');
    expect(code.checkoutRef({ kind: 'issue', ref: '#7', defaultBranch: 'trunk' })).toBe('trunk');
  });

  it('names the commit identity of a person with a fake noreply address, and refuses an unsafe login', () => {
    expect(code.commitIdentity({ login: 'alice', externalId: '1' })).toEqual({
      name: 'alice',
      email: 'alice@users.noreply.fake.invalid',
    });
    expect(code.commitIdentity({ login: 'a;b', externalId: '1' })).toBeNull();
  });
});

describe('fake code part: skills', () => {
  it('writeSkill then readSkill round-trips with a new sha; conflicts are detected', async () => {
    const w1 = await code.writeSkill(ctx, target, {
      name: 'fix',
      body: '---\ndescription: Fixes\n---\nv1',
      message: 'add',
    });
    expect(w1).toEqual({ kind: 'commit', commitSha: expect.any(String), targetBranch: 'main' });
    const r1 = await code.readSkill(ctx, target, 'fix');
    expect(r1).toMatchObject({ name: 'fix', folder: '.claude/skills', sha: sha(w1) });
    expect(r1.body).toContain('v1');
    const w2 = await code.writeSkill(ctx, target, { name: 'fix', body: 'v2', message: 'edit', sha: r1.sha });
    expect(w2).not.toEqual(w1);
    await expect(
      code.writeSkill(ctx, target, { name: 'fix', body: 'v3', message: 'edit', sha: r1.sha }),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(await code.listSkills(ctx, target)).toEqual([{ name: 'fix', description: '', folder: '.claude/skills' }]);
    expect(await code.deleteSkill(ctx, target, { name: 'fix', message: 'rm' })).toEqual({
      kind: 'commit',
      commitSha: expect.any(String),
      targetBranch: 'main',
    });
    expect(await code.listSkills(ctx, target)).toEqual([]);
  });

  it('lists the description from the front matter', async () => {
    await code.writeSkill(ctx, target, { name: 'fix', body: '---\ndescription: "Fixes"\n---\nv1', message: 'add' });
    expect((await code.listSkills(ctx, target)).map((s) => s.description)).toEqual(['Fixes']);
  });

  it('targets the repo default branch', async () => {
    const w = await code.writeSkill(
      ctx,
      { ...target, defaultBranch: 'trunk' },
      { name: 'two', body: 'v1', message: 'a' },
    );
    expect(w).toMatchObject({ kind: 'commit', targetBranch: 'trunk' });
  });

  it('mirrors GitHub write semantics: sha required to update, stale sha conflicts, create needs no sha', async () => {
    const created = await code.writeSkill(ctx, target, { name: 'fix', body: 'v1', message: 'add' });
    const conflict = { code: 'conflict' };
    await expect(code.writeSkill(ctx, target, { name: 'fix', body: 'v2', message: 'e' })).rejects.toMatchObject(
      conflict,
    );
    await expect(
      code.writeSkill(ctx, target, { name: 'fix', body: 'v2', message: 'e', sha: 'stale' }),
    ).rejects.toMatchObject(conflict);
    await expect(
      code.writeSkill(ctx, target, { name: 'other', body: 'v2', message: 'e', sha: sha(created) }),
    ).rejects.toMatchObject(conflict);
    await expect(
      code.writeSkill(ctx, target, { name: 'fix', body: 'v2', message: 'e', sha: '' }),
    ).rejects.toMatchObject(conflict);
    expect((await code.writeSkill(ctx, target, { name: 'fresh', body: 'v1', message: 'a', sha: '' })).kind).toBe(
      'commit',
    );
    await code.writeSkill(ctx, target, { name: 'fix', body: 'v2', message: 'e', sha: sha(created) });
    expect((await code.readSkill(ctx, target, 'fix')).body).toBe('v2');
  });

  it('a missing skill is not_found with reason skill_not_found; a bad name is refused', async () => {
    await expect(code.readSkill(ctx, target, 'nope')).rejects.toMatchObject({
      code: 'not_found',
      reason: 'skill_not_found',
    });
    await expect(code.deleteSkill(ctx, target, { name: 'nope', message: 'rm' })).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(code.writeSkill(ctx, target, { name: '../evil', body: 'x', message: 'm' })).rejects.toThrow();
  });

  describe('skill folders', () => {
    const codex: RepoTarget = { ...target, skillFolders: ['.agents/skills'] };
    const opencode: RepoTarget = { ...target, skillFolders: ['.opencode/skills', '.agents/skills', '.claude/skills'] };

    it('a new skill goes to the default agent folder', async () => {
      await code.writeSkill(ctx, target, { name: 'fix', body: 'v1', message: 'a' });
      await code.writeSkill(ctx, opencode, { name: 'two', body: 'v1', message: 'a' });
      await code.writeSkill(ctx, codex, { name: 'three', body: 'v1', message: 'a' });
      expect((await code.readSkill(ctx, target, 'fix')).folder).toBe('.claude/skills');
      expect((await code.readSkill(ctx, opencode, 'two')).folder).toBe('.opencode/skills');
      expect((await code.readSkill(ctx, codex, 'three')).folder).toBe('.agents/skills');
    });

    it('lists every folder in order; a duplicate name keeps the first folder', async () => {
      await store.writeSkillFile(target.repoPath, '.agents/skills', 'fix', 'generic fix');
      await store.writeSkillFile(target.repoPath, '.agents/skills', 'deploy', 'generic deploy');
      await store.writeSkillFile(target.repoPath, '.opencode/skills', 'fix', 'own fix');
      await store.writeSkillFile(target.repoPath, '.opencode/skills', 'review', 'own review');
      await store.writeSkillFile(target.repoPath, '.claude/skills', 'fix', 'claude fix');
      await store.writeSkillFile(target.repoPath, '.claude/skills', 'audit', 'claude audit');
      expect((await code.listSkills(ctx, opencode)).map((s) => [s.name, s.folder])).toEqual([
        ['fix', '.opencode/skills'],
        ['review', '.opencode/skills'],
        ['deploy', '.agents/skills'],
        ['audit', '.claude/skills'],
      ]);
      expect((await code.readSkill(ctx, opencode, 'fix')).body).toBe('own fix');
    });

    it('a Claude project does not see .agents/skills and a Codex project does not see .claude/skills', async () => {
      await store.writeSkillFile(target.repoPath, '.agents/skills', 'fix', 'v1');
      expect(await code.listSkills(ctx, target)).toEqual([]);
      await expect(code.readSkill(ctx, target, 'fix')).rejects.toMatchObject({ code: 'not_found' });
      await store.writeSkillFile(target.repoPath, '.claude/skills', 'other', 'v1');
      expect(await code.listSkills(ctx, codex)).toEqual([{ name: 'fix', description: '', folder: '.agents/skills' }]);
    });

    it('edits and deletes a skill in the folder it lives in; creating over the default folder conflicts', async () => {
      const first = await store.writeSkillFile(target.repoPath, '.agents/skills', 'fix', 'v1');
      await code.writeSkill(ctx, opencode, { name: 'fix', body: 'v2', message: 'e', sha: first });
      expect(await store.readSkillFile(target.repoPath, '.opencode/skills', 'fix')).toBeNull();
      expect((await store.readSkillFile(target.repoPath, '.agents/skills', 'fix'))?.body).toBe('v2');
      await code.deleteSkill(ctx, opencode, { name: 'fix', message: 'rm' });
      expect(await store.readSkillFile(target.repoPath, '.agents/skills', 'fix')).toBeNull();
      await store.writeSkillFile(target.repoPath, '.claude/skills', 'again', 'v1');
      await expect(code.writeSkill(ctx, target, { name: 'again', body: 'v2', message: 'a' })).rejects.toMatchObject({
        code: 'conflict',
      });
    });

    it('a skill reached through a symlinked folder reports the real folder', async () => {
      await store.writeSkillFile(target.repoPath, '.agents/skills', 'fix', 'v1');
      await store.linkSkillPath(target.repoPath, '.claude/skills', '../.agents/skills');
      expect(await code.listSkills(ctx, target)).toEqual([{ name: 'fix', description: '', folder: '.agents/skills' }]);
      expect((await code.readSkill(ctx, target, 'fix')).folder).toBe('.agents/skills');
    });
  });

  describe('protected default branch', () => {
    beforeEach(async () => {
      await store.setBranchProtected(target.repoPath, true);
    });

    it('create returns a change request and leaves the live skill untouched', async () => {
      const r = await code.writeSkill(ctx, target, { name: 'fix', body: 'v1', message: 'add fix' });
      expect(r).toEqual({
        kind: 'change_request',
        sourceBranch: expect.stringMatching(/^agent-desk\/skill-create-fix-/),
        targetBranch: 'main',
        url: expect.stringContaining(`${ORIGIN}/`),
        id: expect.any(String),
      });
      expect(await store.readSkillFile(target.repoPath, '.claude/skills', 'fix')).toBeNull();
    });

    it('update keeps stale-sha protection and does not change the live body', async () => {
      const live = await store.writeSkillFile(target.repoPath, '.claude/skills', 'fix', 'v1');
      await expect(
        code.writeSkill(ctx, target, { name: 'fix', body: 'v2', message: 'e', sha: 'stale' }),
      ).rejects.toMatchObject({ code: 'conflict' });
      const r = await code.writeSkill(
        ctx,
        { ...target, defaultBranch: 'trunk' },
        { name: 'fix', body: 'v2', message: 'e', sha: live },
      );
      expect(r).toMatchObject({ kind: 'change_request', targetBranch: 'trunk' });
      expect(r.kind === 'change_request' && r.sourceBranch).toMatch(/^agent-desk\/skill-update-fix-/);
      expect((await code.readSkill(ctx, target, 'fix')).body).toBe('v1');
    });

    it('delete returns a change request, keeps the skill, and still 404s a missing skill', async () => {
      await store.writeSkillFile(target.repoPath, '.claude/skills', 'fix', 'v1');
      const r = await code.deleteSkill(ctx, target, { name: 'fix', message: 'rm' });
      expect(r.kind === 'change_request' && r.sourceBranch).toMatch(/^agent-desk\/skill-delete-fix-/);
      expect((await code.readSkill(ctx, target, 'fix')).body).toBe('v1');
      await expect(code.deleteSkill(ctx, target, { name: 'nope', message: 'rm' })).rejects.toMatchObject({
        code: 'not_found',
      });
    });

    it('gives each submission its own branch and id; other repos stay direct-commit', async () => {
      const a = await code.writeSkill(ctx, target, { name: 'fix', body: 'v1', message: 'a' });
      const b = await code.writeSkill(ctx, target, { name: 'fix', body: 'v1', message: 'b' });
      expect(a).not.toEqual(b);
      const other = await code.writeSkill(
        ctx,
        { ...target, repoPath: 'dev/demo-2' },
        { name: 'fix', body: 'v1', message: 'a' },
      );
      expect(other.kind).toBe('commit');
    });
  });
});

describe('fake code part: repo files', () => {
  it('reads a seeded repo file and returns null for a missing one', async () => {
    expect(await code.readRepoFile(ctx, target, '.claude/settings.json')).toBeNull();
    await store.writeRepoFile('dev/demo', '.claude/settings.json', '{"a":1}');
    expect(await code.readRepoFile(ctx, target, '.claude/settings.json')).toBe('{"a":1}');
  });

  it('a directory path is unavailable with reason repo_file_unreadable', async () => {
    await store.writeRepoFile('dev/demo', '.claude/settings.json', '{}');
    await expect(code.readRepoFile(ctx, target, '.claude')).rejects.toMatchObject({
      code: 'unavailable',
      reason: 'repo_file_unreadable',
    });
  });
});

describe('fake code part: change requests', () => {
  it('findChangeRequest returns the change request opened for a branch', async () => {
    await store.setBranchProtected('dev/demo', true);
    const r = await code.writeSkill(ctx, target, { name: 'fix', body: 'v1', message: 'add' });
    if (r.kind !== 'change_request') throw new Error('expected a change request');
    expect(await code.findChangeRequest(ctx, { repoPath: 'dev/demo', branch: r.sourceBranch })).toEqual({
      ref: `#${r.id}`,
      url: `https://localhost:3443/fake/dev/demo/pulls/${r.id}`,
    });
    expect(await code.findChangeRequest(ctx, { repoPath: 'dev/demo', branch: 'nope' })).toBeNull();
  });

  it('changeRequestOrigin says who created a change request and when, and null for one that is not there', async () => {
    const id = await store.addChangeRequest({
      repoPath: 'dev/demo',
      sourceBranch: 'e2e/origin',
      targetBranch: 'main',
      title: 'T',
      message: 'm',
      author: 'someone-else',
    });
    const origin = await code.changeRequestOrigin?.(ctx, { repoPath: 'dev/demo', ref: `#${id}` });
    expect(origin).toMatchObject({ author: 'someone-else', authorIsDesk: false });
    expect(origin?.url.endsWith(`/fake/dev/demo/pulls/${id}`)).toBe(true);
    expect(Number.isNaN(Date.parse(origin?.createdAt ?? ''))).toBe(false);
    expect(await code.changeRequestOrigin?.(ctx, { repoPath: 'dev/demo', ref: '#999' })).toBeNull();
    expect(await code.changeRequestOrigin?.(ctx, { repoPath: 'dev/other', ref: `#${id}` })).toBeNull();
  });

  it('change request links are https on the fake hosts port, as a real code host returns', async () => {
    const https = createCodePart(store, { now, publicOrigin: ORIGIN }, { hostsPort: 3555 });
    const id = await store.addChangeRequest({
      repoPath: 'dev/demo',
      sourceBranch: 'e2e/b',
      targetBranch: 'main',
      title: 'T',
      message: 'm',
    });
    const url = `https://localhost:3555/fake/dev/demo/pulls/${id}`;
    expect(await https.findChangeRequest(ctx, { repoPath: 'dev/demo', branch: 'e2e/b' })).toEqual({
      ref: `#${id}`,
      url,
    });
    expect((await https.getChangeRequest(ctx, { repoPath: 'dev/demo', ref: `#${id}` })).url).toBe(url);
  });

  it('changeRequestStates returns stored PR states; unset, issues and unknown refs are unresolved', async () => {
    const base = { repoPath: 'dev/demo', labels: [], title: 'T' };
    await store.addTicket({ ...base, number: 1, kind: 'pr', prState: 'merged' });
    await store.addTicket({ ...base, number: 2, kind: 'pr' });
    await store.addTicket({ ...base, number: 3, kind: 'issue', prState: 'open' });
    await store.addTicket({ ...base, repoPath: 'other/repo', number: 4, kind: 'pr', prState: 'open' });
    const out = await code.changeRequestStates(ctx, { repoPath: 'dev/demo', refs: ['#1', '2', '#3', '#4', '#99'] });
    expect(out.states).toEqual({ '#1': 'merged' });
    expect([...out.unresolved].sort()).toEqual(['#3', '#4', '#99', '2']);
  });

  it('getChangeRequest returns a PR ticket or an opened change request, and not_found otherwise', async () => {
    await store.addTicket({ repoPath: 'dev/demo', number: 5, kind: 'pr', title: 'P', labels: [] });
    expect(await code.getChangeRequest(ctx, { repoPath: 'dev/demo', ref: '5' })).toMatchObject({
      ref: '#5',
      kind: 'pr',
      title: 'P',
    });
    await expect(code.getChangeRequest(ctx, { repoPath: 'dev/demo', ref: '#9' })).rejects.toMatchObject({
      code: 'not_found',
    });
    await store.setBranchProtected('dev/demo', true);
    const r = await code.writeSkill(ctx, target, { name: 'fix', body: 'v1', message: 'add' });
    if (r.kind !== 'change_request') throw new Error('expected a change request');
    expect(await code.getChangeRequest(ctx, { repoPath: 'dev/demo', ref: `#${r.id}` })).toMatchObject({
      kind: 'pr',
      title: 'Create skill: fix',
    });
  });

  it('changeRequestSource is same_repo for any change request it knows, and not_found otherwise', async () => {
    await store.addTicket({ repoPath: 'dev/demo', number: 5, kind: 'pr', title: 'P', labels: [] });
    expect(await code.changeRequestSource?.(ctx, { repoPath: 'dev/demo', ref: '#5' })).toBe('same_repo');
    await expect(code.changeRequestSource?.(ctx, { repoPath: 'dev/demo', ref: '#9' })).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(code.changeRequestSource?.(ctx, { repoPath: 'dev/demo', ref: 'x' })).rejects.toMatchObject({
      code: 'not_found',
    });
    await store.setBranchProtected('dev/demo', true);
    const r = await code.writeSkill(ctx, target, { name: 'fix', body: 'v1', message: 'add' });
    if (r.kind !== 'change_request') throw new Error('expected a change request');
    expect(await code.changeRequestSource?.(ctx, { repoPath: 'dev/demo', ref: `#${r.id}` })).toBe('same_repo');
  });

  it('changeRequestSource is fork only for a pull request with the test-only fake-fork label', async () => {
    await store.addTicket({
      repoPath: 'dev/demo',
      number: 6,
      kind: 'pr',
      title: 'P',
      labels: [{ name: 'fake-fork', color: 'ededed' }],
    });
    await store.addTicket({
      repoPath: 'dev/demo',
      number: 7,
      kind: 'pr',
      title: 'P',
      labels: [{ name: 'other', color: 'ededed' }],
    });
    expect(await code.changeRequestSource?.(ctx, { repoPath: 'dev/demo', ref: '#6' })).toBe('fork');
    expect(await code.changeRequestSource?.(ctx, { repoPath: 'dev/demo', ref: '#7' })).toBe('same_repo');
  });

  it("getChangeRequest gives a PR's linkedRefs as the board does: its own linked plus the issues whose linked lists it", async () => {
    const base = { repoPath: 'dev/demo', title: 'T', labels: [] };
    await store.addTicket({ ...base, number: 10, kind: 'pr', linked: [3] });
    await store.addTicket({ ...base, number: 4, kind: 'issue', linked: [10] });
    await store.addTicket({ ...base, number: 5, kind: 'issue', linked: [99] });
    expect((await code.getChangeRequest(ctx, { repoPath: 'dev/demo', ref: '#10' })).linkedRefs).toEqual(['#3', '#4']);
  });

  it('comments on a change request and polls only the comments on PR tickets', async () => {
    await store.addTicket({ repoPath: 'dev/demo', number: 5, kind: 'pr', title: 'P', labels: [] });
    await store.addTicket({ repoPath: 'dev/demo', number: 6, kind: 'issue', title: 'I', labels: [] });
    const since = new Date(t).toISOString();
    const { commentId } = await code.commentOnChangeRequest(ctx, { repoPath: 'dev/demo', ref: '5', text: 'hi' });
    await store.addComment({ repoPath: 'dev/demo', ticketRef: '#6', body: 'issue talk', author: 'me' });
    const res = await code.pollChangeRequestEvents(ctx, { repoPath: 'dev/demo', cursor: { since, etag: null } });
    if (res.kind !== 'events') throw new Error('expected events');
    expect(res.events.map((e) => [e.commentId, e.ticketRef, e.ticketKind, e.path])).toEqual([
      [commentId, '#5', 'pr', 'dev/demo'],
    ]);
  });

  it('polls the comments on issues too when the host asks for them', async () => {
    await store.addTicket({ repoPath: 'dev/demo', number: 6, kind: 'issue', title: 'I', labels: [] });
    const since = new Date(t).toISOString();
    await store.addComment({ repoPath: 'dev/demo', ticketRef: '#6', body: '/fix', author: 'me' });
    const res = await code.pollChangeRequestEvents(ctx, {
      repoPath: 'dev/demo',
      cursor: { since, etag: null },
      issues: true,
    });
    if (res.kind !== 'events') throw new Error('expected events');
    expect(res.events.map((e) => [e.ticketRef, e.ticketKind])).toEqual([['#6', 'issue']]);
  });
});

describe('fake code part: revoked connection', () => {
  it('every call on a revoked connection throws reauth', async () => {
    await store.setRevoked(ctx.externalId, true);
    const reauth = { code: 'reauth' };
    await expect(code.listRepos(ctx)).rejects.toMatchObject(reauth);
    await expect(code.mintWorkspaceToken(ctx, { repoPath: 'dev/demo' })).rejects.toMatchObject(reauth);
    await expect(code.listSkills(ctx, target)).rejects.toMatchObject(reauth);
    await expect(code.readRepoFile(ctx, target, 'a')).rejects.toMatchObject(reauth);
    await expect(code.findChangeRequest(ctx, { repoPath: 'dev/demo', branch: 'b' })).rejects.toMatchObject(reauth);
    await expect(
      code.pollChangeRequestEvents(ctx, {
        repoPath: 'dev/demo',
        cursor: { since: new Date(0).toISOString(), etag: null },
      }),
    ).rejects.toMatchObject(reauth);
  });
});

describe('comment id shapes', () => {
  it('the fake comment link gives its webhook commentId', async () => {
    const shapes = code.commentIdShapes ?? [];
    const links = shapes.filter((s) => s.kind === 'link');
    expect(links).toHaveLength(1);
    const commentId = 'c-4f1a9b2e-7d3c-4e55-9a10-0123456789ab';
    const body = JSON.stringify({
      deliveryId: 'd1',
      commentId,
      repoPath: 'dev/demo',
      ticketRef: '1',
      body: '/fix',
      author: 'me',
      authorId: 'me',
    });
    const parsed = await createWebhookPart('dev', now).parseWebhook({ headers: {}, rawBody: body });
    expect(parsed?.event.commentId).toBe(commentId);
    const link = `${ORIGIN}/fake/dev/demo/issues/1#fake-comment-${commentId}`;
    const [shape] = links;
    const match = shape?.kind === 'link' ? new RegExp(shape.pattern).exec(link) : null;
    expect(match?.[1]).toBe(parsed?.event.commentId);
  });
});

describe('comment commands', () => {
  it('names the fake comment command', () => {
    expect(code.commentCommands).toEqual([{ words: ['fake-scm', 'comment'] }]);
  });
});

describe('fake code part: a stored pull request link', () => {
  it('getChangeRequest gives a stored PR an https link on the fake hosts port', async () => {
    const https = createCodePart(store, { now, publicOrigin: ORIGIN }, { hostsPort: 3555 });
    await store.addTicket({ repoPath: 'dev/demo', number: 5, kind: 'pr', title: 'P', labels: [] });
    expect((await https.getChangeRequest(ctx, { repoPath: 'dev/demo', ref: '5' })).url).toBe(
      'https://localhost:3555/fake/dev/demo/pulls/5',
    );
  });
});

describe('closing line', () => {
  const line = { prefix: 'Authorized by ', line: 'Authorized by `dana`', onlyIfMissing: false };
  const open = (sourceBranch: string, message: string) =>
    store.addChangeRequest({ repoPath: 'dev/demo', sourceBranch, targetBranch: 'main', title: 'T', message });

  it('closing line: reads, then writes once', async () => {
    const other = await open('a', 'first');
    const id = await open('b', 'Fixes it.');
    const write = vi.spyOn(store, 'setChangeRequestMessage');
    await code.ensureChangeRequestLine?.(ctx, { repoPath: 'dev/demo', ref: `#${id}`, ...line });
    expect(write).toHaveBeenCalledTimes(1);
    expect((await store.listChangeRequests()).map((c) => [c.id, c.message])).toEqual([
      [other, 'first'],
      [id, 'Fixes it.\n\nAuthorized by `dana`'],
    ]);
  });

  it('closing line: writes nothing when correct', async () => {
    const id = await open('b', line.line);
    const write = vi.spyOn(store, 'setChangeRequestMessage');
    await code.ensureChangeRequestLine?.(ctx, { repoPath: 'dev/demo', ref: `#${id}`, ...line });
    expect(write).not.toHaveBeenCalled();
  });

  it('closing line: a change request of another repository is not found', async () => {
    const id = await open('b', 'Fixes it.');
    await expect(
      code.ensureChangeRequestLine?.(ctx, { repoPath: 'dev/demo-2', ref: `#${id}`, ...line }),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect((await store.listChangeRequests())[0]?.message).toBe('Fixes it.');
  });

  it('closing line: a link or a number names a change request of this repository', () => {
    const refOf = (text: string) => code.changeRequestRefOf?.({ repoPath: 'dev/demo', text });
    expect(refOf('https://localhost:3443/fake/dev/demo/pulls/5')).toBe('#5');
    expect(refOf('5')).toBe('#5');
    expect(refOf('#5')).toBe('#5');
  });

  it('closing line: a link to another repository has no ref', () => {
    const refOf = (text: string) => code.changeRequestRefOf?.({ repoPath: 'dev/demo', text });
    for (const text of [
      'https://localhost:3443/fake/dev/demo-2/pulls/5',
      'https://evil.test/fake/dev/demo/pulls/5',
      'x',
    ])
      expect(refOf(text), text).toBeNull();
  });
});

describe('change request commands', () => {
  it('change request: names the commands that create or edit one, and finds what they touched', () => {
    const commands = code.changeRequestCommands ?? [];
    expect(commands.map((c) => c.words.join(' '))).toEqual(['fake-scm pr create', 'fake-scm pr edit']);
    expect(commands.map((c) => c.creates === true)).toEqual([true, false]);
    for (const c of commands) expect(c.notWith).toEqual(expect.arrayContaining(['--web']));
    for (const c of commands) expect(c.otherRepo).toEqual(['--repo']);
    const [create, edit] = commands;
    const found = new RegExp(create?.link ?? '(?!)').exec('created https://localhost:3443/fake/dev/demo/pulls/5')?.[0];
    expect(found).toBe('https://localhost:3443/fake/dev/demo/pulls/5');
    expect(code.changeRequestRefOf?.({ repoPath: 'dev/demo', text: found ?? '' })).toBe('#5');
    expect(create?.ref).toBeUndefined();
    const isRef = new RegExp(`^(?:${edit?.ref ?? '(?!)'})$`);
    for (const text of ['5', '#5', 'https://localhost:3443/fake/dev/demo/pulls/5'])
      expect(isRef.test(text), text).toBe(true);
    for (const text of ['my-branch', '--title', '$PR']) expect(isRef.test(text), text).toBe(false);
  });
});
