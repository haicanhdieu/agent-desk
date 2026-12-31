import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { sendNew, transcriptStep } from '../transcript.mjs';

const script = join(import.meta.dirname, '..', 'transcript.mjs');
const fixture = join(import.meta.dirname, 'fixtures', 'gemini-transcript', 'session.jsonl');
const SESSION = '11111111-2222-4333-8444-555555555555';
const CWD = '/workspace/repo';
const CANARY = 'fake-credential-canary-0000';

interface Wire {
  id: string;
  at?: string;
  kind: string;
  text: string;
  tool?: string;
  call?: string;
  failed?: boolean;
  format?: string;
}

let home: string;
let stateDir: string;
let out: string;
let session: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'gemini-transcript-'));
  stateDir = join(home, '.agentdesk');
  out = join(home, 'out.log');
  const dir = join(home, '.gemini', 'tmp', 'repo', 'chats');
  await mkdir(dir, { recursive: true });
  session = join(dir, 'session-2026-12-30T08-07-11111111.jsonl');
  await writeFile(session, await readFile(fixture, 'utf8'));
});

const sent = async (): Promise<Wire[]> =>
  existsSync(out)
    ? (await readFile(out, 'utf8'))
        .split('\n')
        .filter((l) => l.startsWith('agentdesk: transcript '))
        .map((l) => JSON.parse(Buffer.from(l.split(' ')[2] ?? '', 'base64').toString('utf8')) as Wire)
    : [];
const send = () => sendNew({ paths: [session], stateDir, out, cwd: CWD });
const bare = (entries: Wire[]) => entries.map(({ id: _id, at: _at, call: _call, ...rest }) => rest);
const message = (id: string, type: string, rest: Record<string, unknown>) =>
  `${JSON.stringify({ id, timestamp: '2026-12-30T09:00:00.000Z', type, ...rest })}\n`;
const env = () => ({ HOME: home, AGENTDESK_STATE_DIR: stateDir, AGENTDESK_STATUS_OUT: out });

describe('gemini transcript adapter', () => {
  it('draws the recorded session: prompt, commands, a file read, an edit, a new file and the reply', async () => {
    send();
    const entries = await sent();
    expect(bare(entries)).toEqual([
      { kind: 'user', text: 'SCENARIO:tools please MARK' },
      { kind: 'tool', tool: 'Shell', text: 'ls /workspace/repo/does-not-exist' },
      {
        kind: 'result',
        text: "ls: cannot access '/workspace/repo/does-not-exist': No such file or directory",
        failed: true,
      },
      { kind: 'tool', tool: 'ReadFile', text: 'README.md' },
      { kind: 'tool', tool: 'Edit', text: 'README.md' },
      { kind: 'result', text: '@@ -1,1 +1,1 @@\n-alpha line\n+beta line', format: 'diff' },
      { kind: 'tool', tool: 'WriteFile', text: 'NEW.md' },
      { kind: 'result', text: '@@ -0,0 +1,1 @@\n+new file', format: 'diff' },
      { kind: 'tool', tool: 'Shell', text: 'echo done-command' },
      { kind: 'result', text: 'done-command' },
      { kind: 'agent', text: 'Finished the fake turn.' },
    ]);
    expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length);
    expect(entries.every((e) => e.id.startsWith(`${SESSION}:`))).toBe(true);
    expect(entries[1]?.call).toBe(entries[2]?.call);
    expect(entries[1]?.at).toBe('2026-12-30T08:07:06.530Z');
  });

  it('sends nothing twice', async () => {
    send();
    const first = (await sent()).length;
    send();
    expect(await sent()).toHaveLength(first);
  });

  it('skips an unknown record type and a broken line, and keeps the rest', async () => {
    await writeFile(
      session,
      (await readFile(fixture, 'utf8')) +
        message('x1', 'telemetry', { content: 'later record type' }) +
        '{"$rewindTo":"x"}\n{broken\nnull\n' +
        message('x2', 'gemini', { content: [{ text: 'after it' }] }),
    );
    send();
    const texts = (await sent()).map((e) => e.text);
    expect(texts).toContain('Finished the fake turn.');
    expect(texts.at(-1)).toBe('after it');
    expect(texts).not.toContain('later record type');
  });

  it('reads a half-written last line once it is complete', async () => {
    const line = message('h1', 'gemini', { content: 'whole line' });
    await appendFile(session, line.slice(0, 40));
    send();
    expect((await sent()).map((e) => e.text)).not.toContain('whole line');
    await appendFile(session, line.slice(40));
    send();
    expect((await sent()).at(-1)?.text).toBe('whole line');
  });

  it('does not show the reason our own hook gave for one more turn', async () => {
    const reason =
      'Before ending your turn, run `agentdesk-status done "<summary>"` if the task is complete, or `agentdesk-status needs_input "<the question>"` if you need an answer from the human. Then end your turn.';
    await writeFile(session, message('r1', 'user', { content: [{ text: reason }] }));
    send();
    expect(await sent()).toEqual([]);
  });

  it('adds nothing of its own from a call description, the session context or a tool answer', async () => {
    await writeFile(
      session,
      message('c1', 'user', { content: [{ text: `<session_context>\n${CANARY}\n</session_context>` }] }) +
        message('c2', 'user', { content: [{ functionResponse: { response: { output: CANARY } } }] }) +
        message('c3', 'gemini', {
          content: '',
          thoughts: [{ description: CANARY }],
          toolCalls: [
            {
              id: 'read_1',
              name: 'read_file',
              displayName: 'ReadFile',
              description: CANARY,
              args: { file_path: '/workspace/repo/a.txt' },
              status: 'success',
              result: [{ functionResponse: { response: { output: CANARY } } }],
              resultDisplay: '',
            },
          ],
        }),
    );
    send();
    const entries = await sent();
    expect(entries).toHaveLength(1);
    expect(JSON.stringify(entries)).not.toContain(CANARY);
  });

  // In a child with a time limit: a line that never fits would loop for ever, which no test timeout can stop.
  it('cuts a very long tool name, so its line still fits', async () => {
    const call = { id: 'long_1', name: 'x'.repeat(20_000), args: { command: 'ls' }, status: 'success' };
    await writeFile(session, message('l1', 'gemini', { content: '', toolCalls: [call] }));
    const r = spawnSync(process.execPath, [script, 'flush'], {
      cwd: home,
      env: { PATH: process.env.PATH, ...env() },
      timeout: 4000,
    });
    expect([r.status, r.signal]).toEqual([0, null]);
    expect((await sent()).map((e) => e.tool)).toEqual(['x'.repeat(128)]);
  });

  it('a hook call reads the session log under HOME, and nothing outside it', async () => {
    transcriptStep({ transcript_path: fixture, cwd: CWD }, env());
    expect(await sent()).toEqual([]);
    transcriptStep({ transcript_path: session, cwd: CWD }, env());
    expect((await sent()).length).toBeGreaterThan(0);
  });

  it('flush finds the newest session log without a hook', async () => {
    const r = spawnSync(process.execPath, [script, 'flush'], {
      cwd: home,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...env() },
    });
    expect(r.status).toBe(0);
    expect((await sent()).map((e) => e.text)).toContain('Finished the fake turn.');
  });
});
