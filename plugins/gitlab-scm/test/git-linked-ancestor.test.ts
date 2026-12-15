import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commitAndPush, execGit, type GitChange, type GitRunner } from '../src/git';

/** A remote whose commit holds `.agent` as a symlink to a folder outside any clone: writes must not follow it. */
describe('commitAndPush: a symlinked folder in the clone', () => {
  let work: string;
  let bare: string;
  let outside: string;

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

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'gitlab-ancestor-'));
    outside = join(work, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'victim.txt'), 'keep');
    bare = join(work, 'remote.git');
    git(work, 'init', '--bare', '-b', 'main', bare);
    const seed = join(work, 'seed');
    git(work, 'clone', '-q', bare, seed);
    git(seed, 'checkout', '-q', '-b', 'main');
    symlinkSync(outside, join(seed, '.agent')); // committed as mode 120000
    git(seed, 'add', '--all');
    git(seed, 'commit', '-q', '-m', 'seed');
    git(seed, 'push', '-q', 'origin', 'main');
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  it('refuses a file write through it and changes nothing outside the clone', async () => {
    await expect(run([{ path: '.agent/skills/ship/SKILL.md', content: '# ship' }])).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(existsSync(join(outside, 'skills'))).toBe(false);
    expect(readFileSync(join(outside, 'victim.txt'), 'utf8')).toBe('keep');
  });

  it('refuses a link creation through it', async () => {
    await expect(run([{ path: '.agent/skills/ship', symlink: true, target: '../../x' }])).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(existsSync(join(outside, 'skills'))).toBe(false);
  });

  it('refuses a delete through it and leaves the file outside the clone', async () => {
    await expect(run([{ path: '.agent/victim.txt', remove: true }])).rejects.toMatchObject({ code: 'not_found' });
    expect(readFileSync(join(outside, 'victim.txt'), 'utf8')).toBe('keep');
  });
});
