// Local patch-coverage gate: at least `patch.lines` percent of the lines a branch adds must be covered. CI measures the
// same rule with diff-cover on full coverage; this reads the reports of the tests the change reaches.
// Usage (from the checkout under test): tsx patch-coverage.ts <base-ref> <thresholds-file> <coverage-final.json>...
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { patchLinesThreshold } from './coverage-check';
import { mergeCoverage, type CoverageData } from './coverage-merge';

export interface PatchCoverage {
  covered: number;
  total: number;
  /** `path:line` of every changed line no test ran. */
  uncovered: string[];
}

/** Line numbers each file gains, from `git diff --unified=0`. */
export function changedLines(diff: string): Map<string, number[]> {
  const out = new Map<string, number[]>();
  let file: string | undefined;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line.startsWith('+++ b/') ? line.slice('+++ b/'.length) : undefined;
      continue;
    }
    const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk === null || file === undefined) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    if (count === 0) continue;
    out.set(file, [...(out.get(file) ?? []), ...Array.from({ length: count }, (_, i) => start + i)]);
  }
  return out;
}

/** Files and lines that no report holds (tests, docs, coverage excludes, types) are not measured, as in diff-cover. */
export function patchCoverage(
  changed: Map<string, number[]>,
  reports: CoverageData[],
  repoRoot?: string,
): PatchCoverage {
  const map = mergeCoverage(reports, repoRoot);
  const measured = new Set(map.files());
  const result: PatchCoverage = { covered: 0, total: 0, uncovered: [] };
  for (const [file, lines] of changed) {
    if (!measured.has(file)) continue;
    const hits = map.fileCoverageFor(file).getLineCoverage();
    for (const line of lines) {
      const count = hits[line];
      if (count === undefined) continue;
      result.total++;
      if (count > 0) result.covered++;
      else result.uncovered.push(`${file}:${line}`);
    }
  }
  return result;
}

function main(): void {
  const [base, thresholdsFile, ...files] = process.argv.slice(2);
  if (base === undefined || thresholdsFile === undefined) {
    throw new Error('usage: patch-coverage.ts <base-ref> <thresholds-file> <coverage-final.json>...');
  }
  const required = patchLinesThreshold(JSON.parse(readFileSync(thresholdsFile, 'utf8')));
  const diff = execFileSync('git', ['diff', '--unified=0', '--no-color', `${base}...HEAD`, '--', 'apps', 'packages'], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  // A test job that matched nothing may write no report. Shape is vitest's istanbul coverage-final.json.
  const reports = files.filter((f) => existsSync(f)).map((f) => JSON.parse(readFileSync(f, 'utf8')) as CoverageData);
  const { covered, total, uncovered } = patchCoverage(changedLines(diff), reports, process.cwd());
  if (total === 0) {
    process.stdout.write('patch coverage: no measurable changed lines\n');
    return;
  }
  const pct = (covered / total) * 100;
  const passed = pct >= required;
  const lines = [
    ...(passed ? [] : uncovered.map((u) => `uncovered: ${u}`)),
    `patch coverage: ${pct.toFixed(2)}% (${covered}/${total} changed lines), required ${required}%`,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
  if (!passed) process.exit(1);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();
