import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Runs the guard the way Claude Code does: hook JSON on stdin, decision JSON on stdout.
const guard = resolve(__dirname, 'archived-prototype-guard.mjs');
const dir = 'design/archived-prototype';

function run(stdin: string): { status: number | null; out: string } {
  const r = spawnSync('node', [guard], { input: stdin, encoding: 'utf8' });
  return { status: r.status, out: r.stdout };
}
const call = (tool: string, input: unknown): string => JSON.stringify({ tool_name: tool, tool_input: input });

describe('archived-prototype-guard.mjs', () => {
  it.each<[string, Record<string, string>]>([
    ['Read', { file_path: `/repo/${dir}/project/canvas.json` }],
    ['Read', { file_path: 'C:\\repo\\design\\Archived-Prototype\\a.html' }],
    ['Edit', { file_path: `${dir}/a.html` }],
    ['Write', { file_path: `${dir}/a.html`, content: 'x' }],
    ['Grep', { pattern: 'btn', path: dir }],
    ['Grep', { pattern: 'btn', glob: `${dir}/**` }],
    ['Glob', { pattern: `${dir}/**/*.html` }],
    ['mcp__serena__search_for_pattern', { substring_pattern: 'x', relative_path: dir }],
    ['Bash', { command: `cat ${dir}/project/canvas.json` }],
    ['Bash', { command: `cd design/archived-prototype && ls` }],
    ['Bash', { command: `grep -r btn "${dir}/"` }],
  ])('denies %s %j', (tool, input) => {
    const r = run(call(tool, input));
    expect(r.status).toBe(0);
    expect(JSON.parse(r.out)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringContaining('retired'),
      },
    });
  });

  it.each<[string, Record<string, string>]>([
    ['Read', { file_path: '/repo/apps/web/src/ds/Button.tsx' }],
    ['Grep', { pattern: 'archived-prototype', path: 'docs' }],
    ['Write', { file_path: 'docs/a.md', content: `never read ${dir}/` }],
    ['Bash', { command: `git commit -m "chore: move boards to ${dir}"` }],
    ['Bash', { command: `git commit -F - <<'EOF'\nmoved to ${dir}\nEOF` }],
    ['Bash', { command: 'ls design' }],
  ])('allows %s %j', (tool, input) => {
    expect(run(call(tool, input))).toEqual({ status: 0, out: '' });
  });

  it('allows input it cannot read', () => {
    expect(run('not json')).toEqual({ status: 0, out: '' });
  });
});
