#!/usr/bin/env node
// The gate's result, read from the run's own files, so nobody retells it: a red command can't become "all passed".
//
//   node gate-verdict.mjs collect <rows.jsonl> <class> <spec> <playwright report.json> [--list]
//       appends one row per test. --list: the report of a `--list` run, so every case starts as "none" (no result yet).
//   node gate-verdict.mjs verdict <checkout> <base> --rows <rows.jsonl> --log <verify log> --out <prefix>
//       [--next <file>] [--e2e-ids <file>...]
//       --next: two lines, SINCE= and RED=, the scope of this round (written by the last one, read by the Gate
//       verifier too). It is rewritten for the next round. No file, or --final: the branch scope.
//       prints VERDICT, HEAD, COUNTS, RED, FAILING, SINCE and one "NO RESULT FOR:" per picked spec without a row.
//       <prefix>-red.txt is the next round's --red file; <prefix>-failing.md holds the failures word for word.
//       --final: the last gates run; green writes <prefix's folder>/final-head, which `ready` reads.
//   node gate-verdict.mjs ready <checkout> <state folder>
//       READY: yes, or SKIPPED: what is missing before a PR (both self-reviews, a green final gate on HEAD).
//   Exit: 0 green, 1 red, 2 bad input. Reads files and git only; plain Node, no dependencies.

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const die = (msg) => {
  process.stderr.write(`gate-verdict: ${msg}\n`);
  process.exit(2);
};
const [command, ...args] = process.argv.slice(2);
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const stripAnsi = (s) => s.replace(ANSI, '');

// ---- collect ----
const STATUS = { expected: 'passed', flaky: 'passed', unexpected: 'failed', skipped: 'blocked' };
function* specsOf(suite) {
  yield* suite.specs ?? [];
  for (const s of suite.suites ?? []) yield* specsOf(s);
}
function collect([rows, cls, spec, file, flag]) {
  if (!rows || !cls || !spec || !file) die('usage: collect <rows> <class> <spec> <report.json> [--list]');
  let report;
  try {
    report = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return; // a killed run leaves no report: its cases keep "none"
  }
  for (const s of (report.suites ?? []).flatMap((suite) => [...specsOf(suite)]))
    for (const t of s.tests ?? []) {
      const results = t.results ?? [];
      const last = results[results.length - 1];
      appendFileSync(
        rows,
        `${JSON.stringify({
          class: cls,
          id: `${spec}::${s.title}`,
          status: flag === '--list' ? 'none' : (STATUS[t.status] ?? 'failed'),
          errors: flag === '--list' ? [] : (last?.errors ?? []).map((e) => stripAnsi(e.message ?? '')),
          attachments: flag === '--list' ? [] : (last?.attachments ?? []).map((a) => a.path).filter(Boolean),
        })}\n`,
      );
    }
}

// ---- verdict ----
function verdict(argv) {
  const opt = { rows: null, log: null, out: null, next: null, e2eIds: [] };
  const [checkout, base, ...rest] = argv;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--final') opt.final = true;
    else if (a === '--e2e-ids') while (rest[i + 1] && !rest[i + 1].startsWith('--')) opt.e2eIds.push(rest[++i]);
    else if (a.startsWith('--') && a.slice(2) in opt) opt[a.slice(2)] = rest[++i];
    else die(`unknown option: ${a}`);
  }
  if (!checkout || !base || !opt.rows || !opt.log || !opt.out)
    die('usage: verdict <checkout> <base> --rows <file> --log <file> --out <prefix>');

  const git = spawnSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (git.status !== 0) die(`not a git checkout: ${checkout}`);
  const head = git.stdout.trim();
  const problems = [];

  // e2e: the last row of each case wins (list first, then the run, then any re-run)
  const last = new Map();
  if (existsSync(opt.rows))
    for (const line of readFileSync(opt.rows, 'utf8').split('\n').filter(Boolean)) {
      const row = JSON.parse(line);
      last.set(row.id, row);
    }
  const count = { passed: 0, failed: 0, blocked: 0, none: 0 };
  for (const r of last.values()) count[r.status]++;
  const badRows = [...last.values()].filter((r) => r.status !== 'passed');

  // every spec the picker selects must have a row
  const picker = join(dirname(fileURLToPath(import.meta.url)), '../../shared-scripts/select-tests.mjs');
  const pick = [picker, checkout, base, '--format', 'jobs'];
  if (!opt.final && opt.next && existsSync(opt.next))
    for (const [, key, value] of readFileSync(opt.next, 'utf8').matchAll(/^(SINCE|RED)=(.+)$/gm))
      if (value !== 'none') pick.push(`--${key.toLowerCase()}`, value);
  if (opt.e2eIds.length) pick.push('--e2e-ids', ...opt.e2eIds);
  const jobs = spawnSync('node', pick, { encoding: 'utf8' });
  if (jobs.status !== 0) die(`the test picker failed: ${jobs.stderr}`);
  const missing = jobs.stdout
    .split('\n')
    .filter((l) => l.startsWith('e2e:'))
    .map((l) => l.split('|')[2].split('::')[0])
    .filter((spec) => ![...last.keys()].some((id) => id.startsWith(`${spec}::`)));

  // verify.sh / pr-gates.sh log
  const log = existsSync(opt.log) ? readFileSync(opt.log, 'utf8') : '';
  const lines = log.split('\n');
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('COMMAND: ')) continue;
    let end = i + 1;
    while (
      end < lines.length &&
      !/^(COMMAND|TIMING|FAILED|FAILED_CASE|FAILED_UNNAMED|TREE CLEAN AFTER|VERIFY|FAIL|MEMGUARD):/.test(lines[end])
    )
      end++;
    const text = lines.slice(i, end).join('\n');
    if (!/^EXIT: 0$/m.test(text)) blocks.push(text);
  }
  const failLines = lines.filter((l) => /^(FAIL|MEMGUARD):/.test(l));
  const logHead = /^(?:HEAD: |REUSED: pr-gates PASS @)([0-9a-f]{40})/m.exec(log)?.[1];
  if (!log) problems.push(`no verify log: ${opt.log}`);
  else {
    if (logHead !== head) problems.push(`the verify log is of ${logHead ?? 'no head'}, HEAD is ${head}`);
    if (!/^VERIFY: PASS$/m.test(log)) problems.push('no "VERIFY: PASS" in the verify log');
    if (/^TREE CLEAN AFTER: no/m.test(log)) problems.push('the tree was not clean after verify');
  }

  const green = !problems.length && !badRows.length && !missing.length && !blocks.length && !failLines.length;

  const cases = lines.filter((l) => l.startsWith('FAILED_CASE: ')).map((l) => l.slice('FAILED_CASE: '.length));
  const red = [...new Set([...badRows.map((r) => r.id), ...cases])];
  const redFile = red.length ? `${opt.out}-red.txt` : 'none';
  if (red.length) writeFileSync(redFile, `${red.join('\n')}\n`);

  const failing = [
    ...problems,
    ...missing.map((s) => `NO RESULT FOR: ${s}`),
    ...badRows.map((r) =>
      [`## ${r.id} (${r.status})`, ...r.errors.map((e) => `\`\`\`text\n${e}\n\`\`\``), ...r.attachments].join('\n'),
    ),
    ...blocks.map((b) => `\`\`\`text\n${b}\n\`\`\``),
    ...failLines,
  ];
  const failingFile = failing.length ? `${opt.out}-failing.md` : 'none';
  if (failing.length) writeFileSync(failingFile, `${failing.join('\n\n')}\n`);

  // A later round may scope to the fix only when this one left nothing unnamed.
  const unnamed = !log || logHead !== head || missing.length > 0 || lines.some((l) => l.startsWith('FAILED_UNNAMED: '));
  const redTestsWithoutNames = !cases.length && blocks.some((b) => /^COMMAND: .*vitest run/.test(b));

  if (green && opt.final) writeFileSync(join(dirname(opt.out), 'final-head'), `${head}\n`);

  const since = unnamed || redTestsWithoutNames ? 'none' : head;
  if (opt.next) writeFileSync(opt.next, `SINCE=${since}\nRED=${redFile}\n`);

  console.log(`VERDICT: ${green ? 'GREEN' : 'RED'}`);
  console.log(`HEAD: ${head}`);
  console.log(
    `COUNTS: ${Object.entries(count)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ')}`,
  );
  console.log(`RED: ${redFile}`);
  console.log(`FAILING: ${failingFile}`);
  console.log(`SINCE: ${since}`);
  for (const s of missing) console.log(`NO RESULT FOR: ${s}`);
  for (const p of problems) console.log(`PROBLEM: ${p}`);
  process.exit(green ? 0 : 1);
}

// ---- ready ----
function ready([checkout, state]) {
  if (!checkout || !state) die('usage: ready <checkout> <state folder>');
  const git = spawnSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (git.status !== 0) die(`not a git checkout: ${checkout}`);
  const skipped = [1, 2]
    .filter((r) => !existsSync(join(state, `review-r${r}.md`)))
    .map((r) => `self-review round ${r}`);
  const marker = join(state, 'final-head');
  if (!existsSync(marker) || readFileSync(marker, 'utf8').trim() !== git.stdout.trim()) skipped.push('final gate');
  console.log(skipped.length ? `SKIPPED: ${skipped.join(', ')}` : 'READY: yes');
  process.exit(skipped.length ? 1 : 0);
}

if (command === 'collect') collect(args);
else if (command === 'verdict') verdict(args);
else if (command === 'ready') ready(args);
else die('usage: gate-verdict.mjs collect|verdict|ready …');
