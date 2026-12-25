import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SETUP_SCRIPT_STARTER } from '../src/screens/RunnerSetupScript';

describe('setup script starter, run with bash in a repo', () => {
  let tmp: string;
  let repo: string;

  // Only PATH and HOME: an inherited GIT_DIR or RUNNER_SETUP_SCRIPT would change what the script finds.
  const env = () => ({ PATH: process.env.PATH, HOME: tmp });

  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), 'setup-starter-')));
    repo = join(tmp, 'repo');
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    mkdirSync(join(repo, 'sub'));
    expect(spawnSync('git', ['init', '-q'], { cwd: repo, env: env() }).status).toBe(0);
    writeFileSync(join(tmp, 'starter.sh'), SETUP_SCRIPT_STARTER);
  });

  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const repoSetup = (body: string) => writeFileSync(join(repo, 'scripts/runner-setup.sh'), body);
  // Started below the root, so running from the root is the script's doing.
  const run = ({ cwd = join(repo, 'sub'), vars = {} }: { cwd?: string; vars?: Record<string, string> } = {}) =>
    spawnSync('bash', [join(tmp, 'starter.sh')], { cwd, env: { ...env(), ...vars }, encoding: 'utf8' });

  it('runs scripts/runner-setup.sh from the repo root', () => {
    repoSetup('echo "ran from $PWD"\n');
    const result = run();
    expect(result.stdout).toContain(`ran from ${repo}\n`);
    expect(result.status).toBe(0);
  });

  it('logs a skip and succeeds when the repo has no setup script', () => {
    const result = run();
    expect(result.stdout).toContain(`[bootstrap] scripts/runner-setup.sh not found (repo root: ${repo}), skipping\n`);
    expect(result.status).toBe(0);
  });

  it('fails when the repo setup script fails', () => {
    repoSetup('exit 7\n');
    expect(run().status).toBe(7);
  });

  it('runs the path in RUNNER_SETUP_SCRIPT instead of scripts/runner-setup.sh', () => {
    repoSetup('echo "ran the default"\n');
    mkdirSync(join(repo, 'ci'));
    writeFileSync(join(repo, 'ci/setup.sh'), 'echo "ran override from $PWD"\n');
    const result = run({ vars: { RUNNER_SETUP_SCRIPT: 'ci/setup.sh' } });
    expect(result.stdout).toContain(`ran override from ${repo}\n`);
    expect(result.stdout).not.toContain('ran the default');
    expect(result.status).toBe(0);
  });

  it('outside a checkout, passes over a scripts folder without the setup script', () => {
    // A name of its own: the search looks in /workspace/* before HOME, where real checkouts may be.
    const name = `scripts/${basename(tmp)}.sh`;
    const cwd = join(tmp, 'plain');
    mkdirSync(cwd);
    // $HOME/work is searched before $HOME/repo.
    mkdirSync(join(tmp, 'work/scripts'), { recursive: true });
    writeFileSync(join(repo, name), 'echo "ran from $PWD"\n');
    const result = run({ cwd, vars: { RUNNER_SETUP_SCRIPT: name } });
    expect(result.stdout).toContain(`ran from ${repo}\n`);
    expect(result.status).toBe(0);
  });
});
