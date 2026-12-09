import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// .agent/skills/dev-build/scripts/select-tests.mjs decides which tests a gate runs. The tests drive the real script in a
// throwaway git repo: a base commit, then a change commit, then the picker on base...HEAD. No network, no test runner.
const picker = resolve(__dirname, '..', '.agent', 'skills', 'dev-build', 'scripts', 'select-tests.mjs');

let dir: string;
let repo: string;

const sh = (cmd: string): string =>
  spawnSync('bash', ['-c', cmd], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
  }).stdout.trim();
const put = (files: Record<string, string>): void => {
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(join(repo, dirname(f)), { recursive: true });
    writeFileSync(join(repo, f), body);
  }
};
const commit = (files: Record<string, string>, msg = 'c'): string => {
  put(files);
  sh(`git add -A && git commit -q -m ${msg}`);
  return sh('git rev-parse HEAD');
};
/** Commits `before` as the base, then `after` as the change; returns the base sha. */
const branch = (before: Record<string, string>, after: Record<string, string>): string => {
  const base = commit({ 'README.md': 'x', ...before }, 'base');
  commit(after, 'change');
  return base;
};
const run = (base: string, ...extra: string[]) =>
  spawnSync('node', [picker, repo, base, ...extra], { encoding: 'utf8' });
const picked = (base: string, ...extra: string[]): string[] =>
  run(base, ...extra)
    .stdout.split('\n')
    .filter((l) => l.startsWith('  '))
    .map((l) => l.trim().replace(/\s+\[.*\]$/, ''));

const PKG = { 'packages/a/package.json': '{"name":"@t/a","exports":{".":"./src/index.ts","./sub":"./src/sub.ts"}}' };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'select-tests-'));
  repo = join(dir, 'repo');
  mkdirSync(repo);
  sh('git init -q -b main && git config user.email t@t && git config user.name t');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('select-tests.mjs', () => {
  it('selects changed test files by class and not a deleted one', () => {
    const base = branch(
      { 'packages/a/src/gone.test.ts': 'a' },
      { 'packages/a/src/x.test.ts': 'a', 'packages/a/test/y.int.test.ts': 'b' },
    );
    sh('git rm -q packages/a/src/gone.test.ts && git commit -q -m rm');
    const out = run(base).stdout;
    expect(out).toContain('SELECTED unit packages/a: 1');
    expect(out).toContain('SELECTED int packages/a: 1');
    expect(picked(base)).toEqual(['packages/a/src/x.test.ts', 'packages/a/test/y.int.test.ts']);
  });

  it('selects the test beside a changed source file, unit and integration', () => {
    const base = branch(
      { 'packages/a/src/x.test.ts': 't', 'packages/a/src/x.int.test.ts': 't', 'packages/a/src/z.test.ts': 't' },
      { 'packages/a/src/x.ts': 'export const x = 1;' },
    );
    expect(picked(base)).toEqual(['packages/a/src/x.test.ts', 'packages/a/src/x.int.test.ts']);
  });

  it('selects direct importers one level deep, not importers of importers', () => {
    const base = branch(
      {
        'packages/a/src/x.ts': 'export const x = 1;',
        'packages/a/src/mid.ts': "import { x } from './x';",
        'packages/a/test/b.test.ts': "import { x } from '../src/x';",
        'packages/a/test/c.test.ts': "import { m } from '../src/mid';",
        'packages/a/test/d.test.ts': "import { x } from '../src/x.js';",
        'packages/a/test/e.test.ts': "vi.mock('../src/x');",
      },
      { 'packages/a/src/x.ts': 'export const x = 2;' },
    );
    expect(picked(base)).toEqual([
      'packages/a/test/b.test.ts',
      'packages/a/test/d.test.ts',
      'packages/a/test/e.test.ts',
    ]);
  });

  it('resolves a folder import, a tsconfig path alias and a workspace sub-path', () => {
    const base = branch(
      {
        ...PKG,
        'packages/a/src/x/index.ts': 'export const x = 1;',
        'packages/a/src/sub.ts': 'export const s = 1;',
        'packages/a/test/f.test.ts': "import { x } from '../src/x';",
        'packages/a/tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }',
        'packages/a/test/g.test.ts': "import { x } from '@/x';",
        'packages/b/package.json': '{"name":"@t/b"}',
        'packages/b/src/h.test.ts': "import { s } from '@t/a/sub';",
      },
      { 'packages/a/src/x/index.ts': 'export const x = 2;', 'packages/a/src/sub.ts': 'export const s = 2;' },
    );
    expect(picked(base)).toEqual([
      'packages/a/test/f.test.ts',
      'packages/a/test/g.test.ts',
      'packages/b/src/h.test.ts',
    ]);
  });

  it('selects a package-root importer only when the entry file changed', () => {
    const files = {
      ...PKG,
      'packages/a/src/index.ts': 'export * from "./inner";',
      'packages/a/src/inner.ts': 'export const i = 1;',
      'packages/b/package.json': '{"name":"@t/b"}',
      'packages/b/src/r.test.ts': "import { i } from '@t/a';",
    };
    const inner = branch(files, { 'packages/a/src/inner.ts': 'export const i = 2;' });
    expect(picked(inner)).toEqual([]);
  });

  it('selects the package-root importer when the entry file changed', () => {
    const base = branch(
      {
        ...PKG,
        'packages/a/src/index.ts': 'export {};',
        'packages/b/package.json': '{"name":"@t/b"}',
        'packages/b/src/r.test.ts': "import {} from '@t/a';",
      },
      { 'packages/a/src/index.ts': 'export const e = 1;' },
    );
    expect(picked(base)).toEqual(['packages/b/src/r.test.ts']);
  });

  const SPEC = [
    "import { test } from '@playwright/test';",
    "test('TC-1.1: first', async () => {",
    '  await a();',
    '});',
    "test('TC-1.2: second', async () => {",
    '  await b();',
    '});',
    '',
  ].join('\n');

  it('selects only the e2e case whose lines the diff touches', () => {
    const base = branch(
      { 'apps/web/e2e/mock/s.spec.ts': SPEC },
      { 'apps/web/e2e/mock/s.spec.ts': SPEC.replace('await b();', 'await c();') },
    );
    expect(picked(base)).toEqual(['apps/web/e2e/mock/s.spec.ts::TC-1.2: second (line 5)']);
  });

  it('selects no e2e case and prints UNCOVERED when the diff is outside every test block, never a whole file', () => {
    const base = branch(
      { 'apps/web/e2e/mock/s.spec.ts': SPEC },
      { 'apps/web/e2e/mock/s.spec.ts': SPEC.replace('@playwright/test', '@playwright/test2') },
    );
    expect(picked(base)).toEqual([]);
    expect(run(base).stdout).toContain('UNCOVERED: apps/web/e2e/mock/s.spec.ts');
    expect(run(base, '--format', 'jobs').stdout).toBe('');
  });

  it('selects only the touched case of a serial file, never the whole file', () => {
    const serial = `test.describe.configure({ mode: 'serial' });\n${SPEC}`;
    const base = branch(
      { 'apps/web/e2e/local/s.spec.ts': serial },
      { 'apps/web/e2e/local/s.spec.ts': serial.replace('await a();', 'await z();') },
    );
    expect(picked(base)).toEqual(['apps/web/e2e/local/s.spec.ts::TC-1.1: first (line 3)']);
  });

  const HELPER_SPEC = [
    "import { h, k } from './helpers';",
    "test('TC-2.1: uses h', async () => {",
    '  h();',
    '});',
    "test('TC-2.2: uses k', async () => {",
    '  k();',
    '});',
    '',
  ].join('\n');

  it('does not select a spec that only imports a changed e2e helper without calling the changed export', () => {
    const base = branch(
      {
        'apps/web/e2e/local/helpers.ts': 'export const h = 1;\nexport const k = 1;\n',
        'apps/web/e2e/local/a.spec.ts':
          "import { k } from './helpers';\ntest('TC-3.1: uses k', async () => {\n  k();\n});\n",
        'apps/web/e2e/local/b.spec.ts': "import { x } from './other';\n",
      },
      { 'apps/web/e2e/local/helpers.ts': 'export const h = 2;\nexport const k = 1;\n' },
    );
    expect(picked(base)).toEqual([]);
    expect(run(base, '--format', 'jobs').stdout).toBe('');
  });

  it('selects the case that calls a changed e2e helper export, by name, and no other case', () => {
    const base = branch(
      {
        'apps/web/e2e/local/helpers.ts': 'export const h = 1;\nexport const k = 1;\n',
        'apps/web/e2e/local/a.spec.ts': HELPER_SPEC,
      },
      { 'apps/web/e2e/local/helpers.ts': 'export const h = 2;\nexport const k = 1;\n' },
    );
    expect(picked(base)).toEqual(['apps/web/e2e/local/a.spec.ts::TC-2.1: uses h (line 2)']);
    expect(run(base, '--format', 'jobs').stdout.trim()).toBe(
      'e2e:local|apps/web|apps/web/e2e/local/a.spec.ts::TC-2.1: uses h',
    );
  });

  it('always selects what was red last time', () => {
    const base = branch({ 'packages/a/src/x.test.ts': 't', 'apps/web/e2e/mock/s.spec.ts': SPEC }, { 'docs/n.md': 'n' });
    const red = join(dir, 'red.txt');
    writeFileSync(red, 'packages/a/src/x.test.ts\napps/web/e2e/mock/s.spec.ts::TC-1.1: first\n');
    expect(picked(base, '--red', red)).toEqual([
      'packages/a/src/x.test.ts',
      'apps/web/e2e/mock/s.spec.ts::TC-1.1: first',
    ]);
    expect(run(base, '--red', red).stdout).toContain('[red last time]');
  });

  it("selects the ticket's cases when product code changed, not for a test-only diff", () => {
    const ids = join(dir, 'ids.md');
    writeFileSync(ids, '| TC-1.1 | first |\n| TC-9.9 | none |\n');
    const spec = 'apps/web/e2e/mock/s.spec.ts';
    const base = commit({ README: 'x', [spec]: SPEC }, 'base');
    commit({ [spec]: SPEC.replace('await b();', 'await c();'), 'apps/api/src/p.ts': 'export const p = 1;' }, 'product');
    expect(picked(base, '--e2e-ids', ids)).toEqual([
      `${spec}::TC-1.1: first (line 2)`,
      `${spec}::TC-1.2: second (line 5)`,
    ]);
    commit({ [spec]: SPEC.replace('await b();', 'await d();') }, 'test-only');
    // the last commit only changes a spec: no product code in this scope, so no ticket case is added
    expect(picked(base, '--since', 'HEAD~1', '--e2e-ids', ids)).toEqual([`${spec}::TC-1.2: second (line 5)`]);
  });

  it('lists every package the branch touches under LIGHT, also with --since', () => {
    const base = commit({ 'README.md': 'x' }, 'base');
    commit({ 'packages/a/src/x.ts': '1' }, 'one');
    const first = sh('git rev-parse HEAD');
    commit({ 'apps/api/src/y.ts': '1' }, 'two');
    expect(run(base).stdout).toContain('LIGHT: apps/api packages/a');
    expect(run(base, '--since', first).stdout).toContain('LIGHT: apps/api packages/a');
  });

  it('scopes to the fix with --since', () => {
    const base = commit({ 'README.md': 'x' }, 'base');
    const first = commit({ 'packages/a/src/x.test.ts': 'a' }, 'one');
    commit({ 'packages/a/src/y.test.ts': 'b' }, 'two');
    expect(picked(base)).toEqual(['packages/a/src/x.test.ts', 'packages/a/src/y.test.ts']);
    expect(picked(base, '--since', first)).toEqual(['packages/a/src/y.test.ts']);
  });

  it('prints 0 selected for a docs-only diff, no file lines, no jobs, exit 0', () => {
    const base = branch({}, { 'packages/a/README.md': 'doc' });
    const out = run(base);
    expect(out.status).toBe(0);
    expect(out.stdout).toContain('SELECTED unit packages/a: 0 selected');
    expect(picked(base)).toEqual([]);
    expect(run(base, '--format', 'jobs').stdout).toBe('');
  });

  it('prints UNCOVERED for a source file with no test, and LEFT TO CI for a config change', () => {
    const base = branch(
      {},
      {
        'packages/a/src/lonely.ts': 'export {};',
        'packages/a/package.json': '{}',
        'packages/a/vitest.config.ts': 'export default {};',
      },
    );
    const out = run(base).stdout;
    expect(out).toContain('UNCOVERED: packages/a/src/lonely.ts');
    expect(out).toContain('LEFT TO CI: packages/a/package.json (config change)');
    expect(out).toContain('LEFT TO CI: packages/a/vitest.config.ts (config change)');
    expect(out).not.toContain('UNCOVERED: packages/a/vitest.config.ts');
  });

  it('selects the scripts tests that name a changed shell script', () => {
    const base = branch(
      { 'scripts/foo-sh.test.ts': "run('foo.sh')", 'scripts/bar.test.ts': 'nothing' },
      { 'scripts/foo.sh': '#!/bin/sh' },
    );
    expect(picked(base)).toEqual(['scripts/foo-sh.test.ts']);
  });

  it('prints the same list on every run', () => {
    const base = branch(
      {
        'packages/a/src/x.ts': '1',
        'packages/a/test/b.test.ts': "import '../src/x';",
        'packages/a/test/c.test.ts': "import '../src/x';",
      },
      { 'packages/a/src/x.ts': '2', 'packages/a/src/q.test.ts': 'q' },
    );
    expect(run(base).stdout).toBe(run(base).stdout);
  });

  it('prints one job line per class and package, and one per e2e case', () => {
    const base = branch(
      { 'packages/a/src/x.test.ts': 't', 'apps/web/e2e/mock/s.spec.ts': SPEC },
      { 'packages/a/src/x.test.ts': 'u', 'apps/web/e2e/mock/s.spec.ts': SPEC.replace('await b();', 'await c();') },
    );
    expect(run(base, '--format', 'jobs').stdout.trim().split('\n')).toEqual([
      'unit|packages/a|packages/a/src/x.test.ts',
      'e2e:mock|apps/web|apps/web/e2e/mock/s.spec.ts::TC-1.2: second',
    ]);
  });

  it('exits 2 for an unknown --since sha or a missing checkout', () => {
    const base = branch({}, { 'a.txt': 'a' });
    expect(run(base, '--since', 'deadbeef').status).toBe(2);
    expect(spawnSync('node', [picker, join(dir, 'nope'), base], { encoding: 'utf8' }).status).toBe(2);
  });
});
