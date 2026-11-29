import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Drives scripts/fix-changed.mjs in a throwaway git repo with a stub `pnpm` that records its arguments.
const script = resolve(__dirname, 'fix-changed.mjs');

let dir: string;
let log: string;

const git = (...args: string[]): string => spawnSync('git', args, { cwd: dir, encoding: 'utf8' }).stdout;

function run(args: string[]): { status: number | null; out: string } {
  const r = spawnSync('node', ['scripts/fix-changed.mjs', ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env['PATH'] ?? ''}` },
  });
  return { status: r.status, out: r.stdout };
}

const pnpmCalls = (): string[] => {
  try {
    return readFileSync(log, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fix-changed-'));
  log = join(dir, 'pnpm.log');
  mkdirSync(join(dir, 'bin'));
  mkdirSync(join(dir, 'scripts'));
  copyFileSync(script, join(dir, 'scripts', 'fix-changed.mjs'));
  writeFileSync(join(dir, 'package.json'), '{"name":"t","private":true}\n');
  writeFileSync(
    join(dir, 'bin', 'pnpm'),
    `#!/bin/sh\necho "$@" >> "${log}"\ncase "$*" in *prettier*) echo "// fixed" >> a.ts;; esac\nexit 0\n`,
  );
  chmodSync(join(dir, 'bin', 'pnpm'), 0o755);
  git('init', '-q');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  writeFileSync(join(dir, '.gitignore'), 'bin/\npnpm.log\n');
  writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'b.ts'), 'export const b = 1;\n');
  git('add', '.gitignore', 'package.json', 'scripts');
  git('commit', '-q', '-m', 'init');
  git('add', 'a.ts'); // a.ts staged, b.ts untracked: both "changed"
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('fix-changed --paths', () => {
  it('processes only the given path', () => {
    const r = run(['--paths', 'a.ts']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('fix: clean.');
    const calls = pnpmCalls();
    expect(calls.some((c) => c.includes('prettier') && c.includes('a.ts'))).toBe(true);
    expect(calls.join('\n')).not.toContain('b.ts');
  });

  it('re-stages nothing', () => {
    run(['--paths', 'a.ts']);
    // the stub formatter edited a.ts; the edit must stay unstaged
    expect(git('diff', '--name-only')).toBe('a.ts\n');
  });

  it('skips missing paths', () => {
    const r = run(['--paths', 'a.ts', 'nope.ts']);
    expect(r.status).toBe(0);
    expect(pnpmCalls().join('\n')).not.toContain('nope.ts');
  });

  it('prints no changed files when every path is missing', () => {
    const r = run(['--paths', 'nope.ts']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('fix: no changed files.');
    expect(pnpmCalls()).toEqual([]);
  });

  it('without --paths still re-stages staged files', () => {
    run([]);
    expect(git('diff', '--name-only')).toBe('');
  });

  it('without --paths processes every changed file', () => {
    const r = run([]);
    expect(r.status).toBe(0);
    const joined = pnpmCalls().join('\n');
    expect(joined).toContain('a.ts');
    expect(joined).toContain('b.ts');
  });
});
