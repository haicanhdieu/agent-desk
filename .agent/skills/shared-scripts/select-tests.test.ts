import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// .agent/skills/shared-scripts/select-tests.mjs decides which tests a gate runs. The tests drive the real script in a
// throwaway git repo: a base commit, then a change commit, then the picker on base...HEAD. No network, no test runner.
const picker = resolve(__dirname, 'select-tests.mjs');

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

/** A test file with one case per title; `body` is what each case does. */
const cases = (body: string, ...titles: string[]): string =>
  titles.map((t) => `it('${t}', () => { ${body} });\n`).join('');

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
      { 'packages/a/src/gone.test.ts': cases('a', 'gone') },
      { 'packages/a/src/x.test.ts': cases('a', 'x'), 'packages/a/test/y.int.test.ts': cases('b', 'y') },
    );
    sh('git rm -q packages/a/src/gone.test.ts && git commit -q -m rm');
    const out = run(base).stdout;
    expect(out).toContain('SELECTED unit packages/a: 1');
    expect(out).toContain('SELECTED int packages/a: 1');
    expect(picked(base)).toEqual(['packages/a/src/x.test.ts::x (line 1)', 'packages/a/test/y.int.test.ts::y (line 1)']);
  });

  it('selects only the unit cases the diff touches, never the whole test file', () => {
    const before = cases('a()', 'first', 'second', 'third');
    const base = branch(
      { 'packages/a/src/x.test.ts': before },
      { 'packages/a/src/x.test.ts': before.replace("'second', () => { a()", "'second', () => { b()") },
    );
    expect(picked(base)).toEqual(['packages/a/src/x.test.ts::second (line 2)']);
    expect(run(base, '--format', 'jobs').stdout.trim()).toBe('unit|packages/a|packages/a/src/x.test.ts::second$');
  });

  it('selects, in a test that imports a changed source, only the cases that use a changed export', () => {
    const src = 'export function one() { return 1; }\nexport function two() { return 2; }\n';
    const base = branch(
      {
        'packages/a/src/x.ts': src,
        'packages/a/test/b.test.ts':
          "import { one, two } from '../src/x';\n" + cases('one();', 'uses one') + cases('two();', 'uses two'),
      },
      { 'packages/a/src/x.ts': src.replace('return 2', 'return 3') },
    );
    expect(picked(base)).toEqual(['packages/a/test/b.test.ts::uses two (line 3)']);
  });

  it('joins the cases of one file into one -t pattern, and turns table and template titles into wildcards', () => {
    const base = branch(
      {},
      {
        'packages/a/src/x.test.ts': [
          "it.each([['a', 1]])('%s maps to (%d)', () => {});",
          'it(`row ${n} costs $5`, () => {});',
          "it('says \\'no\\' \"twice\"', () => {});",
          '',
        ].join('\n'),
      },
    );
    const [line] = run(base, '--format', 'jobs').stdout.trim().split('\n');
    const pattern = (line ?? '').split('::')[1] ?? '';
    const re = new RegExp(pattern);
    expect(re.test('group a maps to (1)')).toBe(true);
    expect(re.test('row 7 costs $5')).toBe(true);
    expect(re.test(`says 'no' "twice"`)).toBe(true);
    expect(re.test('some other case')).toBe(false);
    expect(pattern).not.toMatch(/['"`]|\$\{|\$\(/); // safe to quote in a shell
  });

  it('reads cases from code only: test source held in strings, comments or a regex is not a case', () => {
    const base = branch(
      {},
      {
        'packages/a/src/x.test.ts': [
          "// it('in a comment', () => {",
          'const fixture = "it(\'in a string\', () => {";',
          'const tpl = `test(\'in a template ${ one(")") }`;',
          "const re = /it\\('in a regex/;",
          "it('real', () => { run(\"it('nested\"); });",
          '',
        ].join('\n'),
      },
    );
    expect(picked(base)).toEqual(['packages/a/src/x.test.ts::real (line 5)']);
  });

  it('adds the earlier cases of a serial group, which a later case depends on', () => {
    const spec = [
      "test('TC-0: alone', async () => {});",
      "test.describe.serial('flow', () => {",
      "  test('TC-1: create', async () => {});",
      "  test('TC-2: use', async () => { await a(); });",
      "  test('TC-3: delete', async () => {});",
      '});',
      '',
    ].join('\n');
    const base = branch(
      { 'apps/web/e2e/mock/s.spec.ts': spec },
      { 'apps/web/e2e/mock/s.spec.ts': spec.replace('await a();', 'await b();') },
    );
    expect(picked(base)).toEqual([
      'apps/web/e2e/mock/s.spec.ts::TC-1: create (line 3)',
      'apps/web/e2e/mock/s.spec.ts::TC-2: use (line 4)',
    ]);
  });

  it('never turns a --red line without a case title into a whole-file run', () => {
    const base = branch({ 'packages/a/src/x.test.ts': cases('a', 'x') }, { 'docs/n.md': 'n' });
    const red = join(dir, 'red.txt');
    writeFileSync(red, 'packages/a/src/x.test.ts\n');
    expect(picked(base, '--red', red)).toEqual([]);
    expect(run(base, '--red', red).stdout).toContain('UNCOVERED: packages/a/src/x.test.ts');
  });

  it('selects the test beside a changed source file, unit and integration', () => {
    const base = branch(
      {
        'packages/a/src/x.test.ts': cases('x;', 'unit'),
        'packages/a/src/x.int.test.ts': cases('x;', 'int'),
        'packages/a/src/z.test.ts': cases('x;', 'other'),
      },
      { 'packages/a/src/x.ts': 'export const x = 1;' },
    );
    expect(picked(base)).toEqual([
      'packages/a/src/x.test.ts::unit (line 1)',
      'packages/a/src/x.int.test.ts::int (line 1)',
    ]);
  });

  it('selects direct importers one level deep, not importers of importers', () => {
    const base = branch(
      {
        'packages/a/src/x.ts': 'export const x = 1;',
        'packages/a/src/mid.ts': "import { x } from './x';",
        'packages/a/test/b.test.ts': "import { x } from '../src/x';\n" + cases('x;', 'b'),
        'packages/a/test/c.test.ts': "import { m } from '../src/mid';\n" + cases('x;', 'c'),
        'packages/a/test/d.test.ts': "import { x } from '../src/x.js';\n" + cases('x;', 'd'),
        'packages/a/test/e.test.ts': "vi.mock('../src/x');\n" + cases('x;', 'e'),
      },
      { 'packages/a/src/x.ts': 'export const x = 2;' },
    );
    expect(picked(base)).toEqual([
      'packages/a/test/b.test.ts::b (line 2)',
      'packages/a/test/d.test.ts::d (line 2)',
      'packages/a/test/e.test.ts::e (line 2)',
    ]);
  });

  it('resolves a folder import, a tsconfig path alias and a workspace sub-path', () => {
    const base = branch(
      {
        ...PKG,
        'packages/a/src/x/index.ts': 'export const x = 1;',
        'packages/a/src/sub.ts': 'export const s = 1;',
        'packages/a/test/f.test.ts': "import { x } from '../src/x';\n" + cases('x;', 'f'),
        'packages/a/tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }',
        'packages/a/test/g.test.ts': "import { x } from '@/x';\n" + cases('x;', 'g'),
        'packages/b/package.json': '{"name":"@t/b"}',
        'packages/b/src/h.test.ts': "import { s } from '@t/a/sub';\n" + cases('s;', 'h'),
      },
      { 'packages/a/src/x/index.ts': 'export const x = 2;', 'packages/a/src/sub.ts': 'export const s = 2;' },
    );
    expect(picked(base)).toEqual([
      'packages/a/test/f.test.ts::f (line 2)',
      'packages/a/test/g.test.ts::g (line 2)',
      'packages/b/src/h.test.ts::h (line 2)',
    ]);
  });

  it('selects a package-root importer only when the entry file changed', () => {
    const files = {
      ...PKG,
      'packages/a/src/index.ts': 'export * from "./inner";',
      'packages/a/src/inner.ts': 'export const i = 1;',
      'packages/b/package.json': '{"name":"@t/b"}',
      'packages/b/src/r.test.ts': "import { i } from '@t/a';\n" + cases('i;', 'r'),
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
        'packages/b/src/r.test.ts': "import { e } from '@t/a';\n" + cases('e;', 'r'),
      },
      { 'packages/a/src/index.ts': 'export const e = 1;' },
    );
    expect(picked(base)).toEqual(['packages/b/src/r.test.ts::r (line 2)']);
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
      'e2e:local|apps/web|apps/web/e2e/local/a.spec.ts::TC-2\\.1: uses h$',
    );
  });

  it('always selects what was red last time', () => {
    const base = branch(
      { 'packages/a/src/x.test.ts': cases('t', 'x'), 'apps/web/e2e/mock/s.spec.ts': SPEC },
      { 'docs/n.md': 'n' },
    );
    const red = join(dir, 'red.txt');
    writeFileSync(red, 'packages/a/src/x.test.ts::group > x\napps/web/e2e/mock/s.spec.ts::TC-1.1: first\n');
    expect(picked(base, '--red', red)).toEqual([
      'packages/a/src/x.test.ts::x (line 1)',
      'apps/web/e2e/mock/s.spec.ts::TC-1.1: first (line 2)',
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

  it('with --since adds the mock ticket cases on a product change, never the local ones', () => {
    const ids = join(dir, 'ids.md');
    writeFileSync(ids, '| TC-1.1 | first |\n');
    const mock = 'apps/web/e2e/mock/s.spec.ts';
    const local = 'apps/web/e2e/local/s.spec.ts';
    const base = commit({ README: 'x' }, 'base');
    const first = commit({ [mock]: SPEC, [local]: SPEC }, 'specs');
    commit({ 'apps/api/src/p.ts': 'export const p = 1;' }, 'fix');
    expect(picked(base, '--since', first, '--e2e-ids', ids)).toEqual([`${mock}::TC-1.1: first (line 2)`]);
    expect(picked(base, '--e2e-ids', ids)).toContain(`${local}::TC-1.1: first (line 2)`);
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
    const first = commit({ 'packages/a/src/x.test.ts': cases('a', 'x') }, 'one');
    commit({ 'packages/a/src/y.test.ts': cases('b', 'y') }, 'two');
    expect(picked(base)).toEqual(['packages/a/src/x.test.ts::x (line 1)', 'packages/a/src/y.test.ts::y (line 1)']);
    expect(picked(base, '--since', first)).toEqual(['packages/a/src/y.test.ts::y (line 1)']);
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
      {
        'scripts/foo-sh.test.ts': cases("run('foo.sh')", 'runs foo') + cases('nothing', 'other'),
        'scripts/bar.test.ts': cases('nothing', 'bar'),
      },
      { 'scripts/foo.sh': '#!/bin/sh' },
    );
    expect(picked(base)).toEqual(['scripts/foo-sh.test.ts::runs foo (line 1)']);
  });

  it('prints the same list on every run', () => {
    const base = branch(
      {
        'packages/a/src/x.ts': 'export const x = 1;',
        'packages/a/test/b.test.ts': "import { x } from '../src/x';\n" + cases('x;', 'b'),
        'packages/a/test/c.test.ts': "import { x } from '../src/x';\n" + cases('x;', 'c'),
      },
      { 'packages/a/src/x.ts': 'export const x = 2;', 'packages/a/src/q.test.ts': cases('q', 'q') },
    );
    expect(run(base).stdout).toBe(run(base).stdout);
  });

  it('prints one job line per class and package, and one per e2e case', () => {
    const base = branch(
      { 'packages/a/src/x.test.ts': cases('t', 'one', 'two'), 'apps/web/e2e/mock/s.spec.ts': SPEC },
      {
        'packages/a/src/x.test.ts': cases('u', 'one', 'two'),
        'apps/web/e2e/mock/s.spec.ts': SPEC.replace('await b();', 'await c();'),
      },
    );
    expect(run(base, '--format', 'jobs').stdout.trim().split('\n')).toEqual([
      'unit|packages/a|packages/a/src/x.test.ts::(one|two)$',
      'e2e:mock|apps/web|apps/web/e2e/mock/s.spec.ts::TC-1\\.2: second$',
    ]);
  });

  it('exits 2 for an unknown --since sha or a missing checkout', () => {
    const base = branch({}, { 'a.txt': 'a' });
    expect(run(base, '--since', 'deadbeef').status).toBe(2);
    expect(spawnSync('node', [picker, join(dir, 'nope'), base], { encoding: 'utf8' }).status).toBe(2);
  });
});
