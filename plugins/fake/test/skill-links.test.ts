import { mkdtemp, readlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { CodePart, ConnectionContext, RepoTarget } from '@agentdesk/plugin-sdk';
import { createCodePart } from '../src/code';
import { FakeStore } from '../src/store';

let t = Date.parse('2026-11-12T10:00:00Z');
const now = () => new Date((t += 1000));
const ctx: ConnectionContext = { connectionId: 'c1', externalId: 'fake-org-a', config: {}, credential: {} };
const target: RepoTarget = {
  repoPath: 'dev/demo',
  skillFolders: ['.agent/skills', '.claude/skills'],
  linkFolders: ['.claude/skills', '.agents/skills'],
};
let dir: string;
let store: FakeStore;
let code: CodePart;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fake-links-'));
  store = new FakeStore(dir, now);
  code = createCodePart(store, { now, publicOrigin: 'http://localhost:3000' });
});

const linkOnDisk = (folder: string, name: string): Promise<string> =>
  readlink(join(dir, 'skills', 'dev', 'demo', folder, `${name}.md`));

describe('fake code part: skill symlinks', () => {
  it('a new skill is stored once in the shared store and linked from every agent folder', async () => {
    const r = await code.writeSkill(ctx, target, { name: 'fix', body: 'v1', message: 'add' });
    expect(r.kind).toBe('commit');
    expect((await code.readSkill(ctx, target, 'fix')).folder).toBe('.agent/skills');
    expect(await linkOnDisk('.claude/skills', 'fix')).toBe('../../.agent/skills/fix.md');
    expect(await linkOnDisk('.agents/skills', 'fix')).toBe('../../.agent/skills/fix.md');
    expect(await code.listSkillLinks(ctx, target)).toEqual([
      { folder: '.claude/skills', name: 'fix', state: 'linked' },
      { folder: '.agents/skills', name: 'fix', state: 'linked' },
    ]);
  });

  it('an edit changes only the shared file, and every link still reads it', async () => {
    const w = await code.writeSkill(ctx, target, { name: 'fix', body: 'v1', message: 'add' });
    const first = await code.readSkill(ctx, target, 'fix');
    expect(w.kind).toBe('commit');
    await code.writeSkill(ctx, target, { name: 'fix', body: 'v2', message: 'edit', sha: first.sha });
    const viaLink = await code.readSkill(ctx, { ...target, skillFolders: ['.claude/skills'] }, 'fix');
    expect(viaLink.body).toBe('v2');
  });

  it('delete removes the shared skill and its managed links, and nothing else', async () => {
    await code.writeSkill(ctx, target, { name: 'fix', body: 'v1', message: 'add' });
    await store.writeSkillFile('dev/demo', '.agents/skills', 'mine', 'unrelated');
    await code.deleteSkill(ctx, target, { name: 'fix', message: 'rm' });
    await expect(code.readSkill(ctx, target, 'fix')).rejects.toMatchObject({ code: 'not_found' });
    expect(await code.listSkillLinks(ctx, target)).toEqual([]);
    expect(await store.readSkillFile('dev/demo', '.agents/skills', 'mine')).toMatchObject({ body: 'unrelated' });
  });

  it('create stops, writing nothing, when a link path is taken by something else', async () => {
    await store.writeSkillFile('dev/demo', '.claude/skills', 'fix', 'legacy copy');
    await expect(code.writeSkill(ctx, target, { name: 'fix', body: 'v1', message: 'add' })).rejects.toMatchObject({
      code: 'conflict',
    });
    expect((await store.readSkillFile('dev/demo', '.claude/skills', 'fix'))?.body).toBe('legacy copy');
    expect(await store.listSkillNames('dev/demo', '.agent/skills')).toEqual([]);
  });

  it('a skill that predates the shared store stays listed and readable', async () => {
    await store.writeSkillFile('dev/demo', '.claude/skills', 'old', 'legacy');
    expect((await code.listSkills(ctx, target)).map((s) => [s.name, s.folder])).toEqual([['old', '.claude/skills']]);
    expect((await code.readSkill(ctx, target, 'old')).body).toBe('legacy');
  });

  it('reports missing links for an agent folder added later, and creates only those', async () => {
    const one: RepoTarget = { ...target, linkFolders: ['.claude/skills'] };
    await code.writeSkill(ctx, one, { name: 'fix', body: 'v1', message: 'add' });
    const states = await code.listSkillLinks(ctx, target);
    expect(states).toEqual([
      { folder: '.claude/skills', name: 'fix', state: 'linked' },
      { folder: '.agents/skills', name: 'fix', state: 'missing' },
    ]);
    const r = await code.createSkillLinks(ctx, target, {
      links: [
        { folder: '.claude/skills', name: 'fix' },
        { folder: '.agents/skills', name: 'fix' },
      ],
      message: 'link',
    });
    expect(r.created).toEqual([{ folder: '.agents/skills', name: 'fix' }]);
    expect(r.conflicts).toEqual([]);
    expect(r.change?.kind).toBe('commit');
    expect((await code.listSkillLinks(ctx, target)).every((l) => l.state === 'linked')).toBe(true);
  });

  it('never overwrites a taken path: it is reported as a conflict and left alone', async () => {
    await code.writeSkill(ctx, { ...target, linkFolders: [] }, { name: 'fix', body: 'v1', message: 'add' });
    await store.writeSkillFile('dev/demo', '.agents/skills', 'fix', 'someone else');
    const r = await code.createSkillLinks(ctx, target, {
      links: [
        { folder: '.claude/skills', name: 'fix' },
        { folder: '.agents/skills', name: 'fix' },
      ],
      message: 'link',
    });
    expect(r.created).toEqual([{ folder: '.claude/skills', name: 'fix' }]);
    expect(r.conflicts).toEqual([{ folder: '.agents/skills', name: 'fix' }]);
    expect((await store.readSkillFile('dev/demo', '.agents/skills', 'fix'))?.body).toBe('someone else');
  });

  it('with nothing to create there is no change', async () => {
    await code.writeSkill(ctx, target, { name: 'fix', body: 'v1', message: 'add' });
    const r = await code.createSkillLinks(ctx, target, {
      links: [{ folder: '.claude/skills', name: 'fix' }],
      message: 'link',
    });
    expect(r).toEqual({ change: null, created: [], conflicts: [] });
  });

  it('refuses a link to a skill outside the shared store or into a folder that is not an agent folder', async () => {
    await code.writeSkill(ctx, target, { name: 'fix', body: 'v1', message: 'add' });
    await expect(
      code.createSkillLinks(ctx, target, { links: [{ folder: '.claude/skills', name: 'nope' }], message: 'l' }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      code.createSkillLinks(ctx, target, { links: [{ folder: '../../etc', name: 'fix' }], message: 'l' }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('on a protected branch the links come as a change request and nothing is linked yet', async () => {
    await code.writeSkill(ctx, { ...target, linkFolders: [] }, { name: 'fix', body: 'v1', message: 'add' });
    await store.setBranchProtected('dev/demo', true);
    const r = await code.createSkillLinks(ctx, target, {
      links: [{ folder: '.claude/skills', name: 'fix' }],
      message: 'link',
    });
    expect(r.change?.kind).toBe('change_request');
    expect((await code.listSkillLinks(ctx, target)).every((l) => l.state === 'missing')).toBe(true);
  });
});
