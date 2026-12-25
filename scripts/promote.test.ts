import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM module without types
import { parseArgs, plan, PromoteError, report, run } from './promote.mjs';

type Commit = {
  sha: string;
  subject: string;
  pr: number | null;
  files: string[];
  migration: boolean;
  release: boolean;
};

const sha = (n: number) => n.toString(16).padStart(40, '0');
const commit = (n: number, opts: Partial<Commit> = {}): Commit => ({
  sha: sha(n),
  subject: `feat: change ${n} (#${n})`,
  pr: n,
  files: [`f${n}.txt`],
  migration: false,
  release: false,
  ...opts,
});

describe('promote plan', () => {
  const main = [commit(1), commit(2), commit(3)];

  it('takes only the chosen PRs, in main order', () => {
    const { picks, leftOut } = plan(main, new Set(), { prs: [3, 1] });
    expect(picks.map((c: Commit) => c.pr)).toEqual([1, 3]);
    expect(leftOut.map((c: Commit) => c.pr)).toEqual([2]);
  });

  it('takes everything up to a commit and skips what is already on stable', () => {
    const { picks } = plan(main, new Set([sha(1)]), { commit: sha(2) });
    expect(picks.map((c: Commit) => c.pr)).toEqual([2]);
  });

  it('accepts a short sha for the commit, and refuses one that matches more than one', () => {
    const distinct = [commit(1, { sha: `a1${sha(1).slice(2)}` }), commit(2, { sha: `b2${sha(2).slice(2)}` })];
    expect(plan(distinct, new Set(), { commit: 'b2' }).picks.map((c: Commit) => c.pr)).toEqual([1, 2]);
    expect(() => plan(main, new Set(), { commit: '0000000' })).toThrow(/more than one commit/);
  });

  it('never picks a release-please release commit', () => {
    const withRelease = [commit(1), commit(2, { subject: 'chore: release 0.1.1', pr: null, release: true })];
    const { picks } = plan(withRelease, new Set(), { prs: 'all' });
    expect(picks.map((c: Commit) => c.pr)).toEqual([1]);
  });

  it('refuses a migration that would land before an earlier one from main', () => {
    const withMigrations = [commit(1, { migration: true }), commit(2), commit(3, { migration: true })];
    expect(() => plan(withMigrations, new Set(), { prs: [3] })).toThrow(/earlier commits with migrations/);
    expect(plan(withMigrations, new Set(), { prs: [1, 3] }).picks).toHaveLength(2);
    expect(plan(withMigrations, new Set([sha(1)]), { prs: [3] }).picks).toHaveLength(1);
  });

  it('allows a later migration to wait while an earlier one ships', () => {
    const withMigrations = [commit(1, { migration: true }), commit(2, { migration: true })];
    expect(plan(withMigrations, new Set(), { prs: [1] }).picks).toHaveLength(1);
  });

  it('explains an unknown PR, a commit not on main, and nothing left to promote', () => {
    expect(() => plan(main, new Set(), { prs: [9] })).toThrow(/PR #9/);
    expect(() => plan(main, new Set(), { commit: 'abc1234' })).toThrow(/not a commit of main/);
    expect(() => plan(main, new Set([sha(1)]), { prs: [1] })).toThrow(/already on stable/);
    expect(() => plan(main, new Set(main.map((c) => c.sha)), { prs: 'all' })).toThrow(PromoteError);
  });
});

describe('promote arguments', () => {
  it('reads PR lists with commas, spaces and #', () => {
    expect(parseArgs(['--prs', '#12, 7 3']).prs).toEqual([12, 7, 3]);
    expect(parseArgs(['--prs', 'ALL']).prs).toBe('all');
    expect(parseArgs(['--commit', 'abc1234']).commit).toBe('abc1234');
  });

  it('refuses both choices, neither, and values that are not PRs or shas', () => {
    expect(() => parseArgs([])).toThrow(/exactly one/);
    expect(() => parseArgs(['--prs', '1', '--commit', 'abc1234'])).toThrow(/exactly one/);
    expect(() => parseArgs(['--prs', '1; rm -rf /'])).toThrow(/PR numbers/);
    expect(() => parseArgs(['--commit', 'main'])).toThrow(/commit sha/);
    expect(() => parseArgs(['--prs'])).toThrow(/incomplete/);
  });
});

describe('promote on a real repository', () => {
  function repo() {
    const dir = mkdtempSync(join(tmpdir(), 'promote-'));
    const g = (...args: string[]) =>
      execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    g('init', '-q', '-b', 'main');
    g('config', 'user.email', 'test@example.invalid');
    g('config', 'user.name', 'test');
    g('config', 'commit.gpgsign', 'false');
    const put = (path: string, body: string, subject: string) => {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      writeFileSync(join(dir, path), body);
      g('add', '-A');
      g('commit', '-q', '-m', subject);
      return g('rev-parse', 'HEAD');
    };
    put('app.txt', 'one\n', 'chore: start');
    g('branch', 'stable');
    return { dir, g, put };
  }

  it('ships C alone, then A and B later without repeating C', () => {
    const { dir, g, put } = repo();
    put('a.txt', 'a\n', 'feat: add a (#1)');
    put('b.txt', 'b\n', 'feat: add b (#2)');
    put('c.txt', 'c\n', 'fix: add c (#3)');

    const first = run(dir, ['--prs', '3', '--main', 'main', '--stable', 'stable', '--branch', 'promote/1']);
    expect(first.applied.map((c: Commit) => c.pr)).toEqual([3]);
    g('branch', '-f', 'stable', 'promote/1');

    const reportFile = join(dir, '..', `promote-report-${Date.now()}.md`);
    const second = run(dir, [
      '--prs',
      'all',
      '--main',
      'main',
      '--stable',
      'stable',
      '--branch',
      'promote/2',
      '--report',
      reportFile,
    ]);
    expect(second.applied.map((c: Commit) => c.pr)).toEqual([1, 2]);
    g('branch', '-f', 'stable', 'promote/2');

    expect(g('log', '--format=%s', 'main..stable').split('\n')).toEqual([
      'feat: add b (#2)',
      'feat: add a (#1)',
      'fix: add c (#3)',
    ]);
    expect(g('diff', 'main', 'stable', '--stat')).toBe('');
    expect(readFileSync(reportFile, 'utf8')).toContain('Rebase and merge');
  });

  it('drops a pick whose change is already on stable', () => {
    const { dir, g, put } = repo();
    put('fix.txt', 'fixed\n', 'fix: the bug (#1)');
    put('more.txt', 'more\n', 'feat: more (#2)');
    g('switch', '-q', 'stable');
    put('fix.txt', 'fixed\n', 'fix: the bug by hand');
    g('switch', '-q', 'main');
    const result = run(dir, ['--prs', 'all', '--main', 'main', '--stable', 'stable', '--branch', 'promote/1']);
    expect(result.empty.map((c: Commit) => c.pr)).toEqual([1]);
    expect(result.applied.map((c: Commit) => c.pr)).toEqual([2]);
  });

  it('stops on a conflict and names the earlier commit it needs', () => {
    const { dir, put } = repo();
    put('app.txt', 'two\n', 'feat: change the app (#1)');
    put('app.txt', 'three\n', 'feat: change it again (#2)');
    let message = '';
    try {
      run(dir, ['--prs', '2', '--main', 'main', '--stable', 'stable', '--branch', 'promote/1']);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toMatch(/feat: change it again \(#2\) conflicts on stable in app\.txt\./);
    expect(message).toMatch(/touched those files: \w+ feat: change the app \(#1\)/);
  });

  const ADR = 'docs/adr/0001-app.md';
  const adr = (verified: string, rule = 'The app MUST start.') =>
    `# App\n\n- Status: Accepted\n- Last verified: ${verified}\n\n## Scope\n\n${'Unchanged line.\n'.repeat(8)}\n- ${rule}\n`;

  it("takes the picked commit's line when an ADR conflicts only in its Last verified line", () => {
    const { dir, g, put } = repo();
    put(ADR, adr('2026-01-01 against aaaa'), 'docs: verify the app (#1)');
    put(ADR, adr('2026-01-02 against bbbb', 'The app MUST stop.'), 'feat: stop the app (#2)');
    g('switch', '-q', 'stable');
    put(ADR, adr('2026-01-03 against cccc'), 'docs: verify the app on stable');
    g('switch', '-q', 'main');
    const result = run(dir, ['--prs', '2', '--main', 'main', '--stable', 'stable', '--branch', 'promote/1']);
    expect(result.applied.map((c: Commit) => c.pr)).toEqual([2]);
    expect(g('show', `promote/1:${ADR}`)).toBe(g('show', `main:${ADR}`));
    // The commit is main's own, with the trailer the next promotion reads.
    expect(g('log', '-1', '--format=%B', 'promote/1')).toBe(
      `feat: stop the app (#2)\n\n(cherry picked from commit ${g('rev-parse', 'main')})`,
    );
  });

  it('still stops when an ADR conflicts in more than its Last verified line', () => {
    const { dir, g, put } = repo();
    put(ADR, adr('2026-01-01 against aaaa'), 'docs: verify the app (#1)');
    put(ADR, adr('2026-01-02 against bbbb', 'The app MUST stop.'), 'feat: stop the app (#2)');
    g('switch', '-q', 'stable');
    put(ADR, adr('2026-01-03 against cccc', 'The app MUST wait.'), 'docs: change the app on stable');
    g('switch', '-q', 'main');
    expect(() => run(dir, ['--prs', '2', '--main', 'main', '--stable', 'stable', '--branch', 'promote/1'])).toThrow(
      /feat: stop the app \(#2\) conflicts on stable in docs\/adr\/0001-app\.md/,
    );
    expect(g('status', '--porcelain')).toBe('');
  });

  it("takes a merged PR's branch commit as that PR's commit on main, and names one that is not merged", () => {
    const { dir, g, put } = repo();
    g('remote', 'add', 'origin', dir);
    const branchCommit = (name: string, pr: number) => {
      g('switch', '-q', '-c', name, 'main');
      const head = put(`${name}.txt`, `${name}\n`, `feat: ${name}`);
      g('update-ref', `refs/pull/${pr}/head`, head);
      g('switch', '-q', 'main');
      return head;
    };
    const merged = branchCommit('a', 1);
    const waiting = branchCommit('w', 9);
    const onMain = put('a.txt', 'a\n', 'feat: add a (#1)');
    put('b.txt', 'b\n', 'feat: add b (#2)');
    const refs = ['--main', 'main', '--stable', 'stable'];

    const result = run(dir, ['--commit', merged, ...refs]);
    expect(result.picks.map((c: Commit) => c.sha)).toEqual([onMain]);
    expect(result.note).toBe(
      `${merged.slice(0, 8)} is the branch commit of PR #1: used ${onMain.slice(0, 8)}, its commit on main`,
    );
    expect(() => run(dir, ['--commit', waiting, ...refs])).toThrow(
      /branch commit of PR #9, which has no commit on main/,
    );
    expect(() => run(dir, ['--commit', 'abc1234', ...refs])).toThrow(/not a commit of main/);
  });

  it('writes a report that lists what stayed on main', () => {
    const text = report({ applied: [commit(1)], empty: [], leftOut: [commit(2)] });
    expect(text).toContain('## Still only on main');
    expect(text).toContain('feat: change 2 (#2)');
  });
});
