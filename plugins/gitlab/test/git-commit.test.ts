import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commitAndPush, execGit, type GitChange, type GitRunner } from '../src/git';

/** A remote whose repo ignores the agent folders and already holds a skill: what a create must still get right. */
describe('commitAndPush: ignored folders and taken paths', () => {
  let work: string;
  let bare: string;

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { cwd, encoding: 'utf8' });
  const localGit: GitRunner = (args, opts) => {
    const at = args.indexOf('--');
    const patched = args[0] === 'clone' && at >= 0 ? args.map((a, i) => (i === at + 1 ? `file://${bare}` : a)) : args;
    return execGit(patched, opts);
  };
  const run = (changes: GitChange[]): Promise<string> =>
    commitAndPush(localGit, {
      url: 'https://gitlab.example/acme/widgets.git',
      username: 'oauth2',
      token: 'glpat-x',
      base: 'main',
      branch: 'main',
      message: 'm',
      changes,
    });
  const filesOnRemote = (): string[] => git(bare, 'ls-tree', '-r', '--name-only', 'main').split('\n').filter(Boolean);

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'gitlab-commit-'));
    bare = join(work, 'remote.git');
    git(work, 'init', '--bare', '-b', 'main', bare);
    const seed = join(work, 'seed');
    git(work, 'clone', '-q', bare, seed);
    git(seed, 'checkout', '-q', '-b', 'main');
    writeFileSync(join(seed, '.gitignore'), '.claude/\n.agents/\n');
    mkdirSync(join(seed, '.agent/skills/taken'), { recursive: true });
    writeFileSync(join(seed, '.agent/skills/taken/SKILL.md'), 'original');
    git(seed, 'add', '--all');
    git(seed, 'commit', '-q', '-m', 'seed');
    git(seed, 'push', '-q', 'origin', 'main');
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  it('commits a link inside a folder the repo ignores', async () => {
    await run([
      { path: '.agent/skills/ship/SKILL.md', content: '# ship', create: true },
      { path: '.claude/skills/ship', symlink: true, target: '../../.agent/skills/ship' },
    ]);
    expect(filesOnRemote()).toEqual(expect.arrayContaining(['.agent/skills/ship/SKILL.md', '.claude/skills/ship']));
    expect(git(bare, 'ls-tree', 'main', '.claude/skills/ship')).toMatch(/^120000 /);
  });

  it('a create never overwrites a file that exists: it is a conflict and nothing is pushed', async () => {
    const before = git(bare, 'rev-parse', 'main');
    await expect(run([{ path: '.agent/skills/taken/SKILL.md', content: 'new', create: true }])).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(git(bare, 'rev-parse', 'main')).toBe(before);
    expect(git(bare, 'show', 'main:.agent/skills/taken/SKILL.md')).toBe('original');
  });

  it('an edit (not a create) still replaces the file', async () => {
    await run([{ path: '.agent/skills/taken/SKILL.md', content: 'v2' }]);
    expect(git(bare, 'show', 'main:.agent/skills/taken/SKILL.md')).toBe('v2');
  });
});
