import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = resolve(__dirname, '..', '.agent', 'skills', 'dev-build', 'scripts', 'waves.mjs');
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'waves-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Writes a plan from [dependsOn, file lines] pairs and runs waves.mjs on it. */
const waves = (tasks: [string, string[]][], extra: string[] = []) => {
  const plan = join(dir, 'plan.md');
  writeFileSync(
    plan,
    tasks
      .map(
        ([dep, files], i) =>
          `### Task ${i + 1}: t${i + 1}\n\n**Depends on:** ${dep}\n\n**Files:**\n\n${files.join('\n')}\n`,
      )
      .join('\n'),
  );
  return spawnSync('node', [script, plan, '--max', '3', '--out', join(dir, 'out'), ...extra], { encoding: 'utf8' });
};
const lines = (stdout: string) => stdout.split('\n').filter((line) => line.startsWith('WAVE '));
const route = (name: string) => `- Create: \`apps/web/src/app/routes/${name}.tsx\``;

describe('waves.mjs', () => {
  it('puts independent tasks in one wave and a dependent task in the next', () => {
    const run = waves([
      ['none', ['- Modify: `a/1.ts`']],
      ['none', ['- Modify: `a/2.ts`']],
      ['none', ['- Modify: `a/3.ts`']],
      ['Task 1', ['- Modify: `a/4.ts`']],
    ]);
    expect(run.status).toBe(0);
    expect(lines(run.stdout)).toEqual(['WAVE 1: Task 1 Task 2 Task 3', 'WAVE 2: Task 4']);
    expect(run.stdout).toContain('K=3');
  });

  it('splits same-level tasks that claim the same one-per-wave token', () => {
    const run = waves([
      ['none', [route('a')]],
      ['none', [route('b')]],
      ['none', ['- Modify: `a/3.ts`']],
    ]);
    expect(run.status).toBe(0);
    expect(lines(run.stdout)).toEqual(['WAVE 1: Task 1', 'WAVE 2: Task 2 Task 3']);
  });

  it('keeps a @deps task alone and ahead of its level siblings', () => {
    const run = waves([
      ['none', ['- Modify: `a/1.ts`']],
      ['none', ['- Modify: `apps/web/package.json`']],
      ['none', ['- Modify: `a/3.ts`']],
    ]);
    expect(lines(run.stdout)).toEqual(['WAVE 1: Task 2', 'WAVE 2: Task 1 Task 3']);
  });

  it('keeps a task with no files alone', () => {
    const run = waves([
      ['none', ['- Modify: `a/1.ts`']],
      ['none', []],
      ['none', ['- Modify: `a/3.ts`']],
    ]);
    expect(lines(run.stdout)).toEqual(['WAVE 1: Task 2', 'WAVE 2: Task 1 Task 3']);
  });

  it('writes ownership with listed files, the snapshot path and tokens', () => {
    const run = waves([['none', ['- Test: `a/x.test.ts`', '- Modify: `apps/web/package.json`']]]);
    expect(run.stdout).toContain(`OWNERSHIP: ${join(dir, 'out', 'ownership.json')}`);
    const ownership = JSON.parse(readFileSync(join(dir, 'out', 'ownership.json'), 'utf8'));
    expect(ownership['1']).toEqual(
      expect.arrayContaining(['a/x.test.ts', 'a/__snapshots__/x.test.ts.snap', 'apps/web/package.json', '@deps']),
    );
  });

  it('adds the committed generated files each class token stands for, keeping the tokens', () => {
    const run = waves([
      ['none', [route('a')]],
      ['none', ['- Create: `packages/db/migrations/0099_x.sql`']],
      ['none', ['- Modify: `apps/web/package.json`', '- Modify: `pnpm-lock.yaml`']],
      ['none', ['- Modify: `a/x.ts`']],
    ]);
    expect(run.status, run.stderr).toBe(0);
    const ownership = JSON.parse(readFileSync(join(dir, 'out', 'ownership.json'), 'utf8'));
    expect(ownership['1']).toEqual([
      'apps/web/src/app/routes/a.tsx',
      'apps/web/src/app/routeTree.gen.ts',
      '@routeTree',
    ]);
    expect(ownership['2']).toEqual([
      'packages/db/migrations/0099_x.sql',
      'packages/db/migrations/meta/',
      '@migrations',
    ]);
    // pnpm-lock.yaml is listed once even when the task names it itself.
    expect(ownership['3']).toEqual(['apps/web/package.json', 'pnpm-lock.yaml', '@deps']);
    expect(ownership['4']).toEqual(['a/x.ts']);
  });

  it('never packs a task that names a generated file next to the task whose token makes it', () => {
    const run = waves([
      ['none', [route('a')]],
      ['none', ['- Modify: `apps/web/src/app/routeTree.gen.ts`']],
      ['none', ['- Modify: `a/3.ts`']],
    ]);
    expect(run.status, run.stderr).toBe(0);
    // Greedy: Task 2 opens the next wave, and Task 3 joins the current one (as for a shared token).
    expect(lines(run.stdout)).toEqual(['WAVE 1: Task 1', 'WAVE 2: Task 2 Task 3']);
  });

  it('exits 1 and prints the graph error on a cycle', () => {
    const run = waves([
      ['Task 2', ['- Modify: `a/1.ts`']],
      ['Task 1', ['- Modify: `a/2.ts`']],
    ]);
    expect(run.status).toBe(1);
    expect(run.stdout + run.stderr).toContain('cycle');
    expect(existsSync(join(dir, 'out', 'ownership.json'))).toBe(false);
  });

  it('exits 1 when parallel tasks share a file', () => {
    const run = waves([
      ['none', ['- Modify: `a/x.ts`']],
      ['none', ['- Modify: `a/x.ts`']],
    ]);
    expect(run.status).toBe(1);
    expect(run.stdout + run.stderr).toContain('a/x.ts');
  });

  it('prints one wave per task with --serial', () => {
    const run = spawnSync('node', [script, '--serial', '3'], { encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(lines(run.stdout)).toEqual(['WAVE 1: Task 1', 'WAVE 2: Task 2', 'WAVE 3: Task 3']);
  });

  // .claude/skills is a symlink to ../.agent/skills: the orchestrator runs the script through it, and argv[1] keeps the
  // symlink path while import.meta.url is the real one. The script used to print nothing and exit 0 there.
  it('runs through a symlinked skills folder and writes ownership.json', () => {
    symlinkSync(resolve(__dirname, '..', '.agent', 'skills'), join(dir, 'skills'));
    const viaLink = join(dir, 'skills', 'dev-build', 'scripts', 'waves.mjs');
    const plan = join(dir, 'plan.md');
    writeFileSync(plan, '### Task 1: t1\n\n**Depends on:** none\n\n**Files:**\n\n- Modify: `a/1.ts`\n');
    const run = spawnSync('node', [viaLink, plan, '--max', '2', '--out', join(dir, 'out')], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    expect(lines(run.stdout)).toEqual(['WAVE 1: Task 1']);
    expect(JSON.parse(readFileSync(join(dir, 'out', 'ownership.json'), 'utf8'))).toEqual({ '1': ['a/1.ts'] });
  });

  it('runs through a symlink to the file itself', () => {
    symlinkSync(script, join(dir, 'w.mjs'));
    const run = spawnSync('node', [join(dir, 'w.mjs'), '--serial', '2'], { encoding: 'utf8' });
    expect(lines(run.stdout)).toEqual(['WAVE 1: Task 1', 'WAVE 2: Task 2']);
  });

  it('can be imported without running its command line', () => {
    const code = `import(${JSON.stringify(script)}).then((m) => console.log(typeof m.pack, typeof m.buildOwnership))`;
    const run = spawnSync('node', ['-e', code], { encoding: 'utf8', cwd: dir });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe('function function\n');
  });

  it('is deterministic', () => {
    const tasks: [string, string[]][] = [
      ['none', [route('a')]],
      ['none', [route('b')]],
      ['Task 1', ['- Modify: `a/3.ts`']],
    ];
    expect(waves(tasks).stdout).toBe(waves(tasks).stdout);
  });
});
