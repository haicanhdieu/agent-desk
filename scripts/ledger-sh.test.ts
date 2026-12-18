import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// .agent/skills/dev-build/scripts/ledger.sh: the run's short shared ledger (rules, now, tasks, checks, notes).
const ledgerSh = resolve(__dirname, '..', '.agent', 'skills', 'dev-build', 'scripts', 'ledger.sh');

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ledger-'));
  file = join(dir, 'issue-385.md');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const env = (): NodeJS.ProcessEnv => {
  const inherited = { ...process.env };
  delete inherited['AGENTDESK_LOCK_HELD_LEDGER'];
  delete inherited['DEV_RUN_STATE_DIR'];
  return { ...inherited, TMPDIR: dir, DEV_RUN_STATE_DIR: join(dir, 'runs'), AGENTDESK_LOCK_POLL: '0.05' };
};

const ledger = (
  args: string[],
  input = '',
  extra: NodeJS.ProcessEnv = {},
): { code: number | null; out: string; err: string } => {
  const r = spawnSync('bash', [ledgerSh, ...args], { env: { ...env(), ...extra }, input, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

const read = (): string => readFileSync(file, 'utf8');
const section = (name: string): string[] => {
  const lines = read().split('\n');
  const start = lines.findIndex((l) => l.startsWith(`## ${name}`));
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith('## '));
  return (end === -1 ? rest : rest.slice(0, end)).filter(Boolean);
};

const init = (): void => {
  expect(ledger(['init', file, '#385', 'bug', 'fix/385-sliders']).code).toBe(0);
};

describe('ledger.sh', () => {
  it('path: one file per repo and issue or PR under DEV_RUN_STATE_DIR', () => {
    const r = ledger(['path', 'haicanhdieu/agent-desk', 'issue', '385']);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe(join(dir, 'runs', 'haicanhdieu-agent-desk', 'issue-385.md'));
    expect(ledger(['path', 'a/b', 'pr', '12']).out.trim()).toMatch(/a-b\/pr-12\.md$/);
    expect(ledger(['path', 'a/b;rm', 'issue', '1']).code).toBe(2);
    expect(ledger(['path', 'a/b', 'issue', '1x']).code).toBe(2);
  });

  it('path: defaults to the git common dir, never TMPDIR, so a pod restart keeps the ledger', () => {
    const common = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: __dirname,
      encoding: 'utf8',
    }).stdout.trim();
    const r = ledger(['path', 'a/b', 'issue', '7'], '', { DEV_RUN_STATE_DIR: '' });
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe(join(common, 'dev-build', 'runs', 'a-b', 'issue-7.md'));
    expect(r.out).not.toContain(dir);
  });

  it('state: makes the folder next to the ledger and lists its files oldest first', () => {
    expect(ledger(['state', file]).code).toBe(3);
    init();
    const state = join(dir, 'issue-385.d');
    const first = ledger(['state', file]);
    expect(first.code).toBe(0);
    expect(first.out).toBe(`STATE=${state}\nIDLE_MIN=0\n`);
    expect(existsSync(state)).toBe(true);
    writeFileSync(join(state, 'findings-r1.md'), 'x');
    writeFileSync(join(state, 'verify-r1.log'), 'x');
    const old = new Date(Date.now() - 3600_000);
    utimesSync(join(state, 'verify-r1.log'), old, old);
    expect(ledger(['state', file]).out).toBe(`STATE=${state}\nIDLE_MIN=0\nFILE=verify-r1.log\nFILE=findings-r1.md\n`);
  });

  it('state: IDLE_MIN counts from the newest of the ledger, its watchdog state and the state files', () => {
    init();
    const old = new Date(Date.now() - 45 * 60_000);
    utimesSync(file, old, old);
    expect(ledger(['state', file]).out).toContain('IDLE_MIN=45\n');
    const watchdog = `${file}.watchdog.json`;
    writeFileSync(watchdog, '{}');
    const recent = new Date(Date.now() - 5 * 60_000);
    utimesSync(watchdog, recent, recent);
    expect(ledger(['state', file]).out).toContain('IDLE_MIN=5\n');
  });

  it('init: writes the template once and never overwrites', () => {
    const first = ledger(['init', file, '#385', 'bug', 'fix/385-sliders']);
    expect(first.out).toContain('NEW=yes');
    expect(read().split('\n')[0]).toBe('# Ledger #385 · bug · fix/385-sliders · PR none');
    expect(section('Rules')).toEqual(['- (none yet)']);
    expect(section('Now')).toEqual(['Phase -', 'Next: -']);
    ledger(['note', file, 'Fixer'], 'keep me');
    const again = ledger(['init', file, '#385', 'bug', 'fix/385-sliders']);
    expect(again.out).toContain('NEW=no');
    expect(section('Notes')[0]).toContain('keep me');
    expect(ledger(['init', file, '#1', 'chore', 'x']).code).toBe(2);
  });

  it('writes fail on a missing ledger', () => {
    expect(ledger(['note', file, 'Fixer'], 'x').code).toBe(3);
  });

  it('rule: numbers R and D separately and keeps the source', () => {
    init();
    expect(ledger(['rule', file, 'R', 'prompt'], 'Comment /dev-review on the PR.').out.trim()).toBe('R1');
    expect(ledger(['rule', file, 'R', 'human 05:47'], 'RAM cap 4 GiB.').out.trim()).toBe('R2');
    expect(ledger(['rule', file, 'D', 'Advisor 05:14'], 'Boards in this PR.').out.trim()).toBe('D1');
    expect(section('Rules')).toEqual([
      '- R1 Comment /dev-review on the PR. (prompt)',
      '- R2 RAM cap 4 GiB. (human 05:47)',
      '- D1 Boards in this PR. (Advisor 05:14)',
    ]);
  });

  it('free text: one line, never run by the shell, refused when empty or too long', () => {
    init();
    expect(ledger(['note', file, 'Fixer'], 'a `$(touch pwned)` $HOME\nsecond line\n').code).toBe(0);
    expect(section('Notes')[0]).toBe('- a `$(touch pwned)` $HOME second line (Fixer)');
    expect(existsSync(join(dir, 'pwned'))).toBe(false);
    expect(ledger(['note', file, 'Fixer'], '  \n').code).toBe(2);
    expect(ledger(['note', file, 'Fixer'], 'x'.repeat(241)).code).toBe(2);
  });

  it('now: replaces the phase and next lines', () => {
    init();
    ledger(['now', file, '4 verify · local e2e', 'fix-3 → verify → PR']);
    expect(section('Now')).toEqual(['Phase 4 verify · local e2e', 'Next: fix-3 → verify → PR']);
  });

  it('task, tick and block keep one line per task', () => {
    init();
    ledger(['task', file, 'fix-3'], 'TC-25.4 Save all disabled');
    expect(ledger(['task', file, 'fix-3'], 'again').out).toContain('EXISTS');
    ledger(['block', file, 'fix-3'], 'tries 2, stalled');
    ledger(['block', file, 'fix-3'], 'tries 3, stalled');
    expect(section('Tasks')).toEqual(['- [!] fix-3 - TC-25.4 Save all disabled · tries 3, stalled']);
    expect(ledger(['tick', file, 'fix-3', '455a53e2']).code).toBe(0);
    expect(section('Tasks')).toEqual(['- [x] fix-3 455a53e2 TC-25.4 Save all disabled']);
    expect(ledger(['tick', file, 'nope', '455a53e2']).code).toBe(4);
    expect(ledger(['tick', file, 'fix-3', 'not-a-sha']).code).toBe(2);
  });

  it('check: sets or adds a line by label', () => {
    init();
    ledger(['check', file, 'local e2e', '-', '5/6 · TC-25.4 red']);
    ledger(['check', file, 'PR opened', '-']);
    ledger(['check', file, 'local e2e', 'x', '6/6']);
    expect(section('Checks')).toEqual(['- [x] local e2e: 6/6', '- [ ] PR opened']);
  });

  it('note: newest first, keeps five', () => {
    init();
    for (const n of [1, 2, 3, 4, 5, 6]) ledger(['note', file, 'Fixer'], `n${n}`);
    expect(section('Notes')).toEqual(['- n6 (Fixer)', '- n5 (Fixer)', '- n4 (Fixer)', '- n3 (Fixer)', '- n2 (Fixer)']);
  });

  it('note: takes a role name with spaces', () => {
    init();
    expect(ledger(['note', file, 'Gate verifier'], 'one file at a time fits').code).toBe(0);
    expect(section('Notes')).toEqual(['- one file at a time fits (Gate verifier)']);
    expect(ledger(['note', file, 'Gate;verifier'], 'x').code).toBe(2);
  });

  it('set: changes one field of the title line', () => {
    expect(ledger(['init', file, '#385', 'unknown', '-']).code).toBe(0);
    ledger(['set', file, 'kind', 'bug']);
    ledger(['set', file, 'branch', 'fix/385-sliders']);
    ledger(['set', file, 'pr', 'https://github.com/a/b/pull/9']);
    expect(read().split('\n')[0]).toBe('# Ledger #385 · bug · fix/385-sliders · PR https://github.com/a/b/pull/9');
    expect(ledger(['set', file, 'kind', 'chore']).code).toBe(2);
    expect(ledger(['set', file, 'title', 'x']).code).toBe(2);
  });

  it('parallel writers lose no update', async () => {
    init();
    const tick = (id: string): Promise<number | null> =>
      new Promise((done) => {
        const child = spawn('bash', [ledgerSh, 'note', file, id], { env: env(), stdio: ['pipe', 'ignore', 'ignore'] });
        child.stdin.end(`from ${id}`);
        child.on('close', done);
      });
    expect(await Promise.all(['t1', 't2', 't3', 't4'].map(tick))).toEqual([0, 0, 0, 0]);
    expect(section('Notes')).toHaveLength(4);
  }, 30_000);

  it('unknown command is a usage error', () => {
    writeFileSync(file, '');
    expect(ledger(['frob', file]).code).toBe(2);
  });
});
