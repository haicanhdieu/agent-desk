import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// gate-verdict.mjs turns a gate run's own files (Playwright JSON reports, the verify.sh log) into GREEN or RED, so a
// red command can't be retold as green. gate-e2e.sh is the wrapper that records one picker line.
const verdictJs = resolve(__dirname, 'gate-verdict.mjs');
const gateE2e = resolve(__dirname, 'gate-e2e.sh');
const SPEC = 'apps/web/e2e/mock/s.spec.ts';

let dir: string;
let repo: string;
let head: string;
let base: string;
let rows: string;
let log: string;

const sh = (cmd: string): string =>
  spawnSync('bash', ['-c', cmd], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
  }).stdout.trim();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gate-verdict-'));
  repo = join(dir, 'repo');
  mkdirSync(repo);
  sh(
    'git init -q -b main && git config user.email t@t && git config user.name t && git commit -q --allow-empty -m base',
  );
  base = sh('git rev-parse HEAD');
  mkdirSync(join(repo, 'apps/web/e2e/mock'), { recursive: true });
  writeFileSync(join(repo, SPEC), "test('one', async () => {});\ntest('two', async () => {});\n");
  sh('git add -A && git commit -q -m spec');
  head = sh('git rev-parse HEAD');
  rows = join(dir, 'gate-r1.jsonl');
  log = join(dir, 'verify-r1.log');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const report = (tests: [title: string, status: string, error?: string][]): string => {
  const f = join(dir, 'report.json');
  writeFileSync(
    f,
    JSON.stringify({
      suites: [
        {
          specs: [],
          suites: [
            {
              specs: tests.map(([title, status, error]) => ({
                title,
                tests: [
                  {
                    status,
                    results: error
                      ? [{ errors: [{ message: error }], attachments: [{ name: 'trace', path: '/t/trace.zip' }] }]
                      : [],
                  },
                ],
              })),
            },
          ],
        },
      ],
    }),
  );
  return f;
};
const collect = (file: string, ...extra: string[]) =>
  spawnSync('node', [verdictJs, 'collect', rows, 'e2e:mock', SPEC, file, ...extra], { encoding: 'utf8' });
const verifyLog = (blocks: [command: string, exit: number, out: string][], extra = ''): void => {
  const failed = blocks.some(([, exit]) => exit !== 0);
  writeFileSync(
    log,
    [
      `HEAD: ${head}`,
      ...blocks.map(([c, e, o]) => `COMMAND: ${c}\nEXIT: ${e}\nOUTPUT (last 20 lines):\n${o}`),
      extra,
      'TREE CLEAN AFTER: yes',
      `VERIFY: ${failed ? 'FAIL' : 'PASS'}`,
    ].join('\n') + '\n',
  );
};
const verdict = () => {
  const r = spawnSync(
    'node',
    [verdictJs, 'verdict', repo, base, '--rows', rows, '--log', log, '--out', join(dir, 'r1')],
    {
      encoding: 'utf8',
    },
  );
  const get = (key: string): string => new RegExp(`^${key}: (.*)$`, 'm').exec(r.stdout)?.[1] ?? '';
  return { get, out: r.stdout, status: r.status };
};

describe('gate-verdict.mjs', { timeout: 30_000 }, () => {
  it('is green only when every picked case passed and every command exited 0', () => {
    collect(
      report([
        ['one', 'expected'],
        ['two', 'flaky'],
      ]),
    );
    verifyLog([['pnpm lint', 0, 'ok']]);
    const v = verdict();
    expect(v.get('VERDICT')).toBe('GREEN');
    expect(v.get('SINCE')).toBe(head);
    expect(v.get('RED')).toBe('none');
    expect(v.status).toBe(0);
  });

  it('is red when a command failed, whatever the other lines say, and copies its block verbatim', () => {
    collect(
      report([
        ['one', 'expected'],
        ['two', 'expected'],
      ]),
    );
    verifyLog([['pnpm --filter @agentdesk/web typecheck', 2, 'rules.form.ts(408,5): error TS2345']]);
    const v = verdict();
    expect(v.get('VERDICT')).toBe('RED');
    expect(v.status).toBe(1);
    const failing = readFileSync(v.get('FAILING'), 'utf8');
    expect(failing).toContain('COMMAND: pnpm --filter @agentdesk/web typecheck');
    expect(failing).toContain('rules.form.ts(408,5): error TS2345');
  });

  it('lists failed and blocked cases for --red, with the error and trace for the fixer', () => {
    collect(
      report([
        ['one', 'unexpected', 'expected 3 to be 4'],
        ['two', 'skipped'],
      ]),
    );
    verifyLog([]);
    const v = verdict();
    expect(readFileSync(v.get('RED'), 'utf8')).toBe(`${SPEC}::one\n${SPEC}::two\n`);
    const failing = readFileSync(v.get('FAILING'), 'utf8');
    expect(failing).toContain('expected 3 to be 4');
    expect(failing).toContain('/t/trace.zip');
    expect(v.get('COUNTS')).toBe('passed=0 failed=1 blocked=1 none=0');
  });

  it('keeps a case without a result red when its run was killed after the list', () => {
    collect(
      report([
        ['one', 'skipped'],
        ['two', 'skipped'],
      ]),
      '--list',
    );
    collect(join(dir, 'missing.json'));
    verifyLog([]);
    const v = verdict();
    expect(v.get('VERDICT')).toBe('RED');
    expect(v.get('COUNTS')).toBe('passed=0 failed=0 blocked=0 none=2');
  });

  it('is red when a picked e2e spec has no row at all', () => {
    writeFileSync(join(repo, SPEC), "test('one', async () => {});\ntest('two', async () => { 1; });\n");
    sh('git add -A && git commit -q -m edit');
    head = sh('git rev-parse HEAD');
    verifyLog([]);
    const v = verdict();
    expect(v.get('VERDICT')).toBe('RED');
    expect(v.out).toContain(`NO RESULT FOR: ${SPEC}`);
  });

  it('adds failed unit cases to --red, and falls back to the branch scope when a red test run names none', () => {
    collect(
      report([
        ['one', 'expected'],
        ['two', 'expected'],
      ]),
    );
    verifyLog([['pnpm exec vitest run x', 1, 'boom']], 'FAILED_CASE: packages/a/src/x.test.ts::group > x');
    let v = verdict();
    expect(readFileSync(v.get('RED'), 'utf8')).toBe('packages/a/src/x.test.ts::group > x\n');
    expect(v.get('SINCE')).toBe(head);
    verifyLog([['pnpm exec vitest run x', 1, 'boom']], 'FAILED_UNNAMED: packages_a.unit');
    v = verdict();
    expect(v.get('SINCE')).toBe('none');
  });

  it('is red when the log is of another head or missing', () => {
    collect(
      report([
        ['one', 'expected'],
        ['two', 'expected'],
      ]),
    );
    verifyLog([]);
    sh('git commit -q --allow-empty -m later');
    expect(verdict().get('VERDICT')).toBe('RED');
    rmSync(log);
    const v = verdict();
    expect(v.get('VERDICT')).toBe('RED');
    expect(v.get('SINCE')).toBe('none');
  });

  it("writes the next round's scope to --next, and the branch scope when a picked spec has no result", () => {
    const next = join(dir, 'next.txt');
    const withNext = () =>
      spawnSync(
        'node',
        [verdictJs, 'verdict', repo, base, '--rows', rows, '--log', log, '--out', join(dir, 'r1'), '--next', next],
        { encoding: 'utf8' },
      );
    verifyLog([]);
    withNext();
    expect(readFileSync(next, 'utf8')).toBe('SINCE=none\nRED=none\n');
    collect(
      report([
        ['one', 'unexpected', 'boom'],
        ['two', 'expected'],
      ]),
    );
    withNext();
    expect(readFileSync(next, 'utf8')).toBe(`SINCE=${head}\nRED=${join(dir, 'r1-red.txt')}\n`);
  });

  it('ready says what was skipped until a green final gate on this head and both self-reviews exist', () => {
    const ready = () => spawnSync('node', [verdictJs, 'ready', repo, dir], { encoding: 'utf8' });
    let r = ready();
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('SKIPPED: self-review round 1, self-review round 2, final gate\n');
    writeFileSync(join(dir, 'review-r1.md'), 'x');
    writeFileSync(join(dir, 'review-r2.md'), 'x');
    collect(
      report([
        ['one', 'expected'],
        ['two', 'expected'],
      ]),
    );
    verifyLog([]);
    spawnSync('node', [
      verdictJs,
      'verdict',
      repo,
      base,
      '--rows',
      rows,
      '--log',
      log,
      '--out',
      join(dir, 'r1'),
      '--final',
    ]);
    r = ready();
    expect(r.stdout).toBe('READY: yes\n');
    expect(r.status).toBe(0);
    sh('git commit -q --allow-empty -m later');
    expect(ready().stdout).toBe('SKIPPED: final gate\n');
  });
});

describe('gate-e2e.sh', { timeout: 30_000 }, () => {
  const run = (exit: number) => {
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    const listed = report([['one', 'skipped']]);
    // a stub playwright: --list writes the listed titles; the run writes a failure, or nothing when killed (137)
    writeFileSync(
      join(bin, 'pnpm'),
      `#!/bin/sh\necho "$@" >>"${dir}/calls"\ncase "$*" in *--list*) cp "${listed}" "$PLAYWRIGHT_JSON_OUTPUT_NAME";; *) [ ${exit} = 137 ] || sed 's/skipped/unexpected/' "${listed}" >"$PLAYWRIGHT_JSON_OUTPUT_NAME"; exit ${exit};; esac\n`,
    );
    chmodSync(join(bin, 'pnpm'), 0o755);
    return spawnSync('bash', [gateE2e, rows, 'e2e:mock', SPEC, '(one)$'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env['PATH'] ?? ''}`, MEM_GUARD: join(dir, 'none') },
    });
  };
  const statuses = (): string[] =>
    readFileSync(rows, 'utf8')
      .trim()
      .split('\n')
      .map((l) => (JSON.parse(l) as { status: string }).status);

  it('records the listed cases, then their results, and keeps the exit code', () => {
    expect(run(1).status).toBe(1);
    expect(statuses()).toEqual(['none', 'failed']);
    expect(readFileSync(join(dir, 'calls'), 'utf8')).toContain(
      'playwright test e2e/mock/s.spec.ts -g (one)$ --workers=1',
    );
    expect(existsSync(rows)).toBe(true);
  });

  it('leaves a killed run without a result', () => {
    expect(run(137).status).toBe(137);
    expect(statuses()).toEqual(['none']);
  });
});
