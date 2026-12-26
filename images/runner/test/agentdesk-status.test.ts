import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const script = join(import.meta.dirname, '..', 'agentdesk-status.mjs');

const run = async (args: string[]) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentdesk-status-'));
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd: dir, // not a git checkout
    env: { PATH: process.env.PATH, AGENTDESK_STATE_DIR: dir },
    encoding: 'utf8',
  });
  return { r, file: join(dir, 'state.json') };
};

const git = (cwd: string, ...args: string[]) =>
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });

describe('agentdesk-status pushed branches', () => {
  const sha = (repo: string) => git(repo, 'rev-parse', 'HEAD').stdout.trim();
  /** Moves a remote-tracking ref the way `git push` records it. */
  const push = (repo: string, branch: string) =>
    git(repo, 'update-ref', '-m', 'update by push', `refs/remotes/origin/${branch}`, 'HEAD');
  /** A repo with commit A and origin/main at A, plus the baseline the entrypoint would have recorded then. */
  const setup = async (clonedBranches: string[]) => {
    const repo = await mkdtemp(join(tmpdir(), 'agentdesk-repo-'));
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'a');
    const first = sha(repo);
    for (const b of clonedBranches) git(repo, 'update-ref', `refs/remotes/origin/${b}`, 'HEAD');
    const dir = await mkdtemp(join(tmpdir(), 'agentdesk-status-'));
    await writeFile(join(dir, 'branches-baseline'), clonedBranches.map((b) => `${first} ${b}\n`).join(''));
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'b');
    return { repo, dir };
  };
  const report = async (repo: string, dir: string) => {
    const r = spawnSync(process.execPath, [script, 'done', 'ok'], {
      cwd: repo,
      env: { PATH: process.env.PATH, AGENTDESK_STATE_DIR: dir },
      encoding: 'utf8',
    });
    expect(r.status).toBe(0);
    const saved = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
    expect(saved.declared.state).toBe('done');
    return saved.declared.pushedBranches as string[] | undefined;
  };

  it('reports a branch pushed after the clone and not the ones that existed then', async () => {
    const { repo, dir } = await setup(['main', 'old/branch']);
    push(repo, 'feat/one');
    expect(await report(repo, dir)).toEqual(['feat/one']);
  });

  it('reports a branch that existed at clone time but moved', async () => {
    const { repo, dir } = await setup(['main', 'feat/one']);
    push(repo, 'feat/one');
    expect(await report(repo, dir)).toEqual(['feat/one']);
  });

  it('does not report branches a fetch moved or brought in, only the pushed one', async () => {
    const { repo, dir } = await setup([]);
    const remote = await mkdtemp(join(tmpdir(), 'agentdesk-remote-'));
    git(remote, 'init', '-q', '--bare');
    git(repo, 'remote', 'add', 'origin', remote);
    const colleague = await mkdtemp(join(tmpdir(), 'agentdesk-colleague-'));
    git(colleague, 'clone', '-q', remote, '.');
    git(colleague, 'commit', '-q', '--allow-empty', '-m', 'theirs first');
    git(colleague, 'push', '-q', 'origin', 'HEAD:refs/heads/colleague/old');
    git(repo, 'fetch', '-q', 'origin');
    const cloned = git(repo, 'rev-parse', 'refs/remotes/origin/colleague/old').stdout.trim();
    await writeFile(join(dir, 'branches-baseline'), `${cloned} colleague/old\n`);
    git(colleague, 'commit', '-q', '--allow-empty', '-m', 'theirs');
    git(colleague, 'push', '-q', 'origin', 'HEAD:refs/heads/colleague/old', 'HEAD:refs/heads/colleague/new');
    git(repo, 'fetch', '-q', 'origin');
    git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/feat/mine');
    expect(await report(repo, dir)).toEqual(['feat/mine']);
  });

  it('reports nothing when only baseline branches exist, however many (the agent pushed nothing)', async () => {
    const many = Array.from({ length: 30 }, (_, i) => `b${String(i).padStart(2, '0')}`);
    const { repo, dir } = await setup(many);
    expect(await report(repo, dir)).toBeUndefined();
  });

  it('applies the cap after the filter: the agent branch survives 25 older branches', async () => {
    const many = Array.from({ length: 25 }, (_, i) => `a${String(i).padStart(2, '0')}`);
    const { repo, dir } = await setup(many);
    push(repo, 'zz-agent');
    expect(await report(repo, dir)).toEqual(['zz-agent']);
  });

  it('reports nothing without a baseline file', async () => {
    const { repo, dir } = await setup(['main']);
    await rm(join(dir, 'branches-baseline'));
    git(repo, 'update-ref', 'refs/remotes/origin/feat/one', 'HEAD');
    expect(await report(repo, dir)).toBeUndefined();
  });

  it('omits pushedBranches outside a git checkout', async () => {
    const { r, file } = await run(['done', 'ok']);
    expect(r.status).toBe(0);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ declared: { state: 'done', summary: 'ok' } });
  });
});

describe('agentdesk-status', () => {
  it.each(['done', 'needs_input'])('records a %s declaration and prints a confirmation', async (state) => {
    const { r, file } = await run([state, 'All good']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`status recorded: ${state}\n`);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ declared: { state, summary: 'All good' } });
  });

  it.each([[['working', 'x']], [['done']], [[]], [['done', 'a', 'b']]])(
    'rejects %j with usage and exit 2',
    async (args) => {
      const { r, file } = await run(args);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('usage');
      expect(existsSync(file)).toBe(false);
    },
  );
});
