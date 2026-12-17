import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { CodePart, ConnectionContext, RepoTarget } from '@agentdesk/plugin-sdk';
import { createCodePart } from '../src/code';
import { FakeStore } from '../src/store';

const ctx: ConnectionContext = { connectionId: 'c1', externalId: 'fake-org-a', config: {}, credential: {} };
let store: FakeStore;
let code: CodePart;

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fake-skills-'));
  store = new FakeStore(dir, () => new Date('2026-11-12T10:00:00Z'));
  code = createCodePart(store, { now: () => new Date('2026-11-12T10:00:00Z'), publicOrigin: 'http://localhost:3000' });
});

describe('fake skill folders come from the host', () => {
  it('searches and writes in the folder the host passes, with no built-in default folder', async () => {
    const target: RepoTarget = { repoPath: 'dev/demo', skillFolders: ['.x-agent/skills'] };
    await code.writeSkill(ctx, target, { name: 'fix', body: 'v1', message: 'add' });
    expect(await store.listSkillNames('dev/demo', '.x-agent/skills')).toEqual(['fix']);
    expect(await code.listSkills(ctx, target)).toMatchObject([{ name: 'fix', folder: '.x-agent/skills' }]);
  });

  it('no folders passed by the host means no skill is listed or found', async () => {
    await store.writeSkillFile('dev/demo', '.claude/skills', 'fix', 'v1');
    const target: RepoTarget = { repoPath: 'dev/demo' };
    expect(await code.listSkills(ctx, target)).toEqual([]);
    await expect(code.readSkill(ctx, target, 'fix')).rejects.toMatchObject({ code: 'not_found' });
  });
});
