import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Runs scripts/serena-guard.mjs the way Claude Code does: hook JSON on stdin, decision JSON on stdout.
const guard = resolve(__dirname, 'serena-guard.mjs');
const TOOL = 'mcp__serena__find_symbol';

function run(stdin: string): { status: number | null; out: string } {
  const r = spawnSync('node', [guard], { input: stdin, encoding: 'utf8' });
  return { status: r.status, out: r.stdout };
}
const call = (tool: string, input: unknown): string => JSON.stringify({ tool_name: tool, tool_input: input });

describe('serena-guard.mjs', () => {
  it.each([{}, { relative_path: '' }, { name_path_pattern: 'Foo' }])('denies find_symbol with input %j', (input) => {
    const r = run(call(TOOL, input));
    expect(r.status).toBe(0);
    expect(JSON.parse(r.out)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringContaining('relative_path'),
      },
    });
  });

  it('denies a find_symbol call with no tool_input at all', () => {
    expect(JSON.parse(run(JSON.stringify({ tool_name: TOOL })).out).hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('denies a find_symbol tool with another server prefix form', () => {
    const r = run(call('mcp__serena__other__find_symbol', {}));
    expect(JSON.parse(r.out).hookSpecificOutput.permissionDecision).toBe('deny');
  });

  // The LLM pod simulation (V8) passed relative_path "." and walked the whole checkout: anon memory reached 1.9 GiB
  // and the 2 GiB pod OOM-killed a process. A path that names the checkout's root is no scope at all.
  it.each(['.', './', ' . ', '/', './.', './/'])('denies find_symbol scoped to the root as %j', (relative_path) => {
    const r = run(call(TOOL, { relative_path }));
    expect(JSON.parse(r.out).hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('denies find_symbol scoped to the absolute path of the session root', () => {
    const r = run(
      JSON.stringify({ tool_name: TOOL, cwd: '/workspace/repo', tool_input: { relative_path: '/workspace/repo/' } }),
    );
    expect(JSON.parse(r.out).hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('allows a scoped call', () => {
    expect(run(call(TOOL, { relative_path: 'packages/core' }))).toEqual({ status: 0, out: '' });
  });

  it('allows other tools', () => {
    expect(run(call('mcp__serena__find_referencing_symbols', {}))).toEqual({ status: 0, out: '' });
    expect(run(call('Read', {}))).toEqual({ status: 0, out: '' });
  });

  it.each(['', 'not json', '[]', 'null'])('allows unparseable input %j', (text) => {
    expect(run(text)).toEqual({ status: 0, out: '' });
  });
});
