import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = resolve(__dirname, '..', '.agent', 'skills', 'dev-plan', 'scripts', 'dev-plan.mjs');
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dev-plan-graph-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Writes a plan whose task n depends on `deps[n - 1]` and owns one file, then runs `graph` on it. */
const graph = (deps: string[]) => {
  const plan = join(dir, 'plan.md');
  writeFileSync(
    plan,
    deps
      .map(
        (dep, i) =>
          `### Task ${i + 1}: t${i + 1}\n\n**Depends on:** ${dep}\n\n**Files:**\n\n- Modify: \`a/${i + 1}.ts\`\n`,
      )
      .join('\n'),
  );
  return spawnSync('node', [script, 'graph', plan], { encoding: 'utf8' });
};

describe('dev-plan graph', () => {
  // .claude/skills is a symlink to ../.agent/skills; through it the script used to print nothing and exit 0.
  it('runs through a symlinked skills folder', () => {
    const link = join(dir, 'skills');
    symlinkSync(resolve(__dirname, '..', '.agent', 'skills'), link);
    const plan = join(dir, 'plan.md');
    writeFileSync(plan, '### Task 1: t1\n\n**Depends on:** none\n\n**Files:**\n\n- Modify: `a/1.ts`\n');
    const via = join(link, 'dev-plan', 'scripts', 'dev-plan.mjs');
    const run = spawnSync('node', [via, 'graph', plan], { encoding: 'utf8' });
    expect(run.stdout).toContain('LONGEST_CHAIN: Task 1');
  });

  it('prints one longest chain', () => {
    const run = graph(['none', 'Task 1', 'Task 1', 'Task 3']);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('LONGEST_CHAIN: Task 1 -> Task 3 -> Task 4\n');
  });

  it('picks the lowest task numbers on a tie', () => {
    expect(graph(['none', 'none', 'Task 1, Task 2']).stdout).toContain('LONGEST_CHAIN: Task 1 -> Task 3\n');
  });

  it('prints no chain when the graph has errors', () => {
    const run = graph(['Task 2', 'Task 1']);
    expect(run.status).toBe(1);
    expect(run.stdout).not.toContain('LONGEST_CHAIN');
  });
});

/** Writes a plan from [dependsOn, file lines] pairs and runs `graph` on it. */
const graphOf = (tasks: [string, string[]][]) => {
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
  return spawnSync('node', [script, 'graph', plan], { encoding: 'utf8' });
};

describe('dev-plan graph tokens', () => {
  it('rejects two parallel tasks that both change a package.json (@deps)', () => {
    const run = graphOf([
      ['none', ['- Modify: `apps/api/package.json`']],
      ['none', ['- Modify: `apps/web/package.json`']],
    ]);
    expect(run.status).toBe(1);
    expect(run.stdout).toMatch(/error: .*@deps/);
  });

  it('rejects two parallel tasks that both add migrations (@migrations)', () => {
    const run = graphOf([
      ['none', ['- Create: `packages/db/migrations/0100_a.sql`']],
      ['none', ['- Create: `packages/db/migrations/0101_b.sql`']],
    ]);
    expect(run.status).toBe(1);
    expect(run.stdout).toMatch(/error: .*@migrations/);
  });

  it('accepts the same two tasks when one depends on the other', () => {
    const run = graphOf([
      ['none', ['- Modify: `apps/api/package.json`']],
      ['Task 1', ['- Modify: `apps/web/package.json`']],
    ]);
    expect(run.status).toBe(0);
  });

  it('gives a test file its snapshot, so a parallel task listing that snapshot fails', () => {
    const run = graphOf([
      ['none', ['- Test: `apps/web/src/x.test.ts`']],
      ['none', ['- Modify: `apps/web/src/__snapshots__/x.test.ts.snap`']],
    ]);
    expect(run.status).toBe(1);
    expect(run.stdout).toContain('__snapshots__/x.test.ts.snap');
  });

  it('only warns about @routeTree and @storybook-registry between parallel tasks', () => {
    const run = graphOf([
      ['none', ['- Create: `apps/web/src/app/routes/a.tsx`', '- Modify: `apps/web/scripts/parity.mjs`']],
      ['none', ['- Create: `apps/web/src/app/routes/b.tsx`', '- Modify: `apps/web/src/screens/storyIds.ts`']],
    ]);
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/warning: .*@routeTree/);
    expect(run.stdout).toMatch(/warning: .*@storybook-registry/);
  });
});
