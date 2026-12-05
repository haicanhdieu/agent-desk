import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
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
  it('status reports pushed branches', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'agentdesk-repo-'));
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'x');
    git(repo, 'update-ref', 'refs/remotes/origin/feat/one', 'HEAD');
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const dir = await mkdtemp(join(tmpdir(), 'agentdesk-status-'));
    const r = spawnSync(process.execPath, [script, 'done', 'ok'], {
      cwd: repo,
      env: { PATH: process.env.PATH, AGENTDESK_STATE_DIR: dir },
      encoding: 'utf8',
    });
    expect(r.status).toBe(0);
    const saved = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
    expect(saved.declared.state).toBe('done');
    expect([...saved.declared.pushedBranches].sort()).toEqual(['feat/one', 'main']);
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
