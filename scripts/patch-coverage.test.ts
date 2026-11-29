import { describe, expect, it } from 'vitest';
import { changedLines, patchCoverage } from './patch-coverage';
import type { CoverageData } from './coverage-merge';

/** One statement per line; `hits[i]` is how often line i+1 ran. */
const fileCoverage = (path: string, hits: number[]): CoverageData => ({
  [path]: {
    path,
    statementMap: Object.fromEntries(
      hits.map((_, i) => [i, { start: { line: i + 1, column: 0 }, end: { line: i + 1, column: 1 } }]),
    ),
    fnMap: {},
    branchMap: {},
    s: Object.fromEntries(hits.map((n, i) => [i, n])),
    f: {},
    b: {},
  },
});

const diff = [
  'diff --git a/packages/a/src/x.ts b/packages/a/src/x.ts',
  '--- a/packages/a/src/x.ts',
  '+++ b/packages/a/src/x.ts',
  '@@ -1 +2,3 @@',
  '+a',
  '+b',
  '+c',
  '@@ -9,2 +11,0 @@',
  '-gone',
  '-gone',
  'diff --git a/packages/a/src/old.ts b/packages/a/src/old.ts',
  '--- a/packages/a/src/old.ts',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-gone',
].join('\n');

describe('changedLines', () => {
  it('lists the added lines per file and ignores deletions', () => {
    expect(changedLines(diff)).toEqual(new Map([['packages/a/src/x.ts', [2, 3, 4]]]));
  });
});

describe('patchCoverage', () => {
  const changed = changedLines(diff);

  it('counts only the changed lines, from reports with absolute paths', () => {
    const report = fileCoverage('/any/checkout/packages/a/src/x.ts', [0, 1, 1, 0, 0]);
    expect(patchCoverage(changed, [report])).toEqual({
      covered: 2,
      total: 3,
      uncovered: ['packages/a/src/x.ts:4'],
    });
  });

  it('merges reports, so a line either run covered counts', () => {
    const unit = fileCoverage('packages/a/src/x.ts', [0, 1, 0, 0]);
    const integration = fileCoverage('packages/a/src/x.ts', [0, 0, 1, 1]);
    expect(patchCoverage(changed, [unit, integration])).toMatchObject({ covered: 3, total: 3 });
  });

  it('has nothing to measure for files no report holds (tests, docs, excluded files)', () => {
    expect(patchCoverage(changed, [])).toEqual({ covered: 0, total: 0, uncovered: [] });
  });
});
