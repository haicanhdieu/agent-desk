import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
