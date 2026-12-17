import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM module without types
import { assembleRunnerContext } from './runner-context.mjs';

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'runner-context-'));
  const put = (rel: string, body: string) => {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, body);
  };
  put('images/runner/Dockerfile', 'FROM x');
  put('images/runner/entrypoint.sh', 'echo hi');
  put('images/runner/node_modules/dep/index.js', 'skip me');
  put('images/runner/test/a.test.ts', 'skip me too');
  put('plugins/a-agent/runner/runner.json', '{}');
  put('plugins/a-agent/runner/hook.mjs', 'one');
  put('plugins/a-agent/src/manifest.ts', 'not runner code');
  put('plugins/a-agent/runner/fake/fake-a-log.mjs', 'the fake pod runs this, the image does not');
  put('plugins/b-agent/runner/runner.json', '{}');
  put('plugins/not-an-agent-dir/runner/runner.json', '{}');
  return { root, put };
}

const out = () => join(mkdtempSync(join(tmpdir(), 'runner-ctx-out-')), 'ctx');

describe('runner-context', () => {
  it('copies images/runner and each plugin runner dir into one context', async () => {
    const { root } = repo();
    const dest = out();
    await assembleRunnerContext({ repoRoot: root, outDir: dest });
    expect(readFileSync(join(dest, 'Dockerfile'), 'utf8')).toBe('FROM x');
    expect(readFileSync(join(dest, 'plugins/a-agent/hook.mjs'), 'utf8')).toBe('one');
    expect(readFileSync(join(dest, 'plugins/b-agent/runner.json'), 'utf8')).toBe('{}');
    const { existsSync } = await import('node:fs');
    expect(existsSync(join(dest, 'node_modules'))).toBe(false);
    expect(existsSync(join(dest, 'test'))).toBe(false);
    expect(existsSync(join(dest, 'plugins/a-agent/src'))).toBe(false);
    expect(existsSync(join(dest, 'plugins/a-agent/fake'))).toBe(false);
    expect(existsSync(join(dest, 'plugins/not-an-agent-dir'))).toBe(false);
  });

  it('returns a stable hash that changes when a plugin file changes', async () => {
    const { root, put } = repo();
    const first = await assembleRunnerContext({ repoRoot: root, outDir: out() });
    const again = await assembleRunnerContext({ repoRoot: root, outDir: out() });
    expect(again.hash).toBe(first.hash);
    expect(first.hash).toMatch(/^[0-9a-f]{64}$/);
    put('plugins/a-agent/runner/hook.mjs', 'two');
    const changed = await assembleRunnerContext({ repoRoot: root, outDir: out() });
    expect(changed.hash).not.toBe(first.hash);
  });
});
