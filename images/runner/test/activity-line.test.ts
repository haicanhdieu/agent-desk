import { execFile } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createActivityLine, throttle } from '../agents/activity-line.mjs';

interface Op {
  kind: string;
  id: string;
  text?: string;
  status: string;
  seq: number;
}
interface Line {
  v: number;
  caps?: Record<string, string>;
  ops: Op[];
}

const PREFIX = 'agentdesk: activity ';
const decode = (line: string): Line => {
  expect(line.startsWith(PREFIX)).toBe(true);
  return JSON.parse(Buffer.from(line.slice(PREFIX.length), 'base64').toString('utf8')) as Line;
};
const stateDir = () => mkdtempSync(join(tmpdir(), 'activity-line-'));
const task = (id: string, text = 'do it') => ({ kind: 'task', id, text, status: 'running' });

describe('activity-line', () => {
  it('gives the same seq to a replayed payload', () => {
    const dir = stateDir();
    const a = createActivityLine({ stateDir: dir }).emit([task('t1')]);
    const b = createActivityLine({ stateDir: dir }).emit([task('t1')]);
    expect(decode(b[0]!).ops[0]!.seq).toBe(decode(a[0]!).ops[0]!.seq);
  });

  it('keeps seq growing across a new instance on the same state dir', () => {
    const dir = stateDir();
    const first = decode(createActivityLine({ stateDir: dir }).emit([task('t1')])[0]!).ops[0]!.seq;
    const second = decode(createActivityLine({ stateDir: dir }).emit([task('t2')])[0]!).ops[0]!.seq;
    const changed = decode(createActivityLine({ stateDir: dir }).emit([task('t1', 'other')])[0]!).ops[0]!.seq;
    expect(second).toBeGreaterThan(first);
    expect(changed).toBeGreaterThan(second);
  });

  it('splits 25 ops into two lines of at most 20 ops and puts caps on the first line only', () => {
    const caps = { tasks: 'reported', subagents: 'reported', background: 'unsupported' };
    const ops = Array.from({ length: 25 }, (_, i) => task(`t${i}`));
    const lines = createActivityLine({ stateDir: stateDir(), caps }).emit(ops);
    expect(lines).toHaveLength(2);
    const [one, two] = lines.map(decode);
    expect(one!.ops).toHaveLength(20);
    expect(two!.ops).toHaveLength(5);
    expect(one!.caps).toEqual(caps);
    expect(two!.caps).toBeUndefined();
    expect(one!.v).toBe(1);
  });

  it('keeps every line under 8000 base64 characters', () => {
    const ops = Array.from({ length: 20 }, (_, i) => task(`t${i}`.padEnd(100, 'x'), 'x'.repeat(1000)));
    const lines = createActivityLine({ stateDir: stateDir() }).emit(ops);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(line.length - PREFIX.length).toBeLessThanOrEqual(8000);
    expect(lines.flatMap((l) => decode(l).ops)).toHaveLength(20);
  });

  it('cuts a 300 character text to 200 characters with an ellipsis', () => {
    const [line] = createActivityLine({ stateDir: stateDir() }).emit([task('t1', 'a'.repeat(300))]);
    const text = decode(line!).ops[0]!.text!;
    expect(text).toHaveLength(200);
    expect(text.endsWith('…')).toBe(true);
  });

  it('emits nothing for no ops and no caps', () => {
    expect(createActivityLine({ stateDir: stateDir() }).emit([])).toEqual([]);
  });

  it('throttles inside 2 seconds with an injected clock', () => {
    expect(throttle(1500, 1000)).toBe(false);
    expect(throttle(3000, 1000)).toBe(true);
    expect(throttle(1000, null)).toBe(true);
    expect(throttle(1200, 1000, 100)).toBe(true);
  });

  it('gives every concurrent writer process its own seq', async () => {
    const dir = stateDir();
    const lineModule = new URL('../agents/activity-line.mjs', import.meta.url).href;
    const code = `const { createActivityLine } = await import(process.argv[1]);
const w = createActivityLine({ stateDir: process.argv[2] });
const seqs = [];
for (let i = 0; i < 25; i++) {
  const [line] = w.emit([{ kind: 'task', id: process.argv[3] + '-' + i, text: 'x', status: 'running' }]);
  seqs.push(JSON.parse(Buffer.from(line.slice('agentdesk: activity '.length), 'base64').toString()).ops[0].seq);
}
console.log(JSON.stringify(seqs));`;
    const runOne = (n: number) =>
      new Promise<number[]>((resolve, reject) => {
        execFile(
          process.execPath,
          ['--input-type=module', '-e', code, lineModule, dir, String(n)],
          { timeout: 30_000 },
          (err, stdout) => (err ? reject(err) : resolve(JSON.parse(stdout) as number[])),
        );
      });
    const all = (await Promise.all(Array.from({ length: 8 }, (_, n) => runOne(n)))).flat();
    expect(all).toHaveLength(200);
    expect(new Set(all).size).toBe(200);
  });
});
