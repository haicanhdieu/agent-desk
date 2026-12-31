import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { expectConformingUsageMapper, totalTokens, type UsageWire } from '@agentdesk/plugin-sdk/testkit';
import { mapUsage, sendNew, transcriptStep } from '../transcript.mjs';

const script = join(import.meta.dirname, '..', 'transcript.mjs');
const fixture = join(import.meta.dirname, 'fixtures', 'copilot-transcript', 'events.jsonl');
const SESSION = '11111111-1111-4111-8111-111111111111';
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
  home = await mkdtemp(join(tmpdir(), 'copilot-transcript-'));
  stateDir = join(home, '.agentdesk');
  out = join(home, 'out.log');
  const dir = join(home, '.copilot', 'session-state', SESSION);
  await mkdir(dir, { recursive: true });
  session = join(dir, 'events.jsonl');
  await writeFile(session, await readFile(fixture, 'utf8'));
});

const protocol = async <T>(prefix: string): Promise<T[]> =>
  existsSync(out)
    ? (await readFile(out, 'utf8'))
        .split('\n')
        .filter((l) => l.startsWith(prefix))
        .map((l) => JSON.parse(Buffer.from(l.split(' ')[2] ?? '', 'base64').toString('utf8')) as T)
    : [];
const sent = () => protocol<Wire>('agentdesk: transcript ');
const send = () => sendNew({ paths: [session], stateDir, out, cwd: CWD });
const bare = (entries: Wire[]) => entries.map(({ id: _id, at: _at, call: _call, ...rest }) => rest);
const row = (id: string, type: string, data: Record<string, unknown>) =>
  `${JSON.stringify({ id, type, data, timestamp: '2026-12-30T11:00:00.000Z' })}\n`;
const env = () => ({ HOME: home, AGENTDESK_STATE_DIR: stateDir, AGENTDESK_STATUS_OUT: out });

describe('copilot transcript adapter', () => {
  it('draws the recorded session: prompt, commands, a file read, an edit, a new file and the reply', async () => {
    send();
    const entries = await sent();
    expect(bare(entries)).toEqual([
      { kind: 'user', text: 'SCENARIO:tools please' },
      { kind: 'tool', tool: 'bash', text: 'ls /workspace/repo/does-not-exist' },
      {
        kind: 'result',
        text: "ls: cannot access '/workspace/repo/does-not-exist': No such file or directory",
        failed: true,
      },
      { kind: 'tool', tool: 'view', text: 'README.md' },
      { kind: 'tool', tool: 'edit', text: 'README.md' },
      { kind: 'result', text: '@@ -1,2 +1,2 @@\n-alpha line\n+beta line', format: 'diff' },
      { kind: 'tool', tool: 'create', text: 'NEW.md' },
      { kind: 'result', text: '@@ -1,0 +1,1 @@\n+new file', format: 'diff' },
      { kind: 'tool', tool: 'bash', text: 'echo done-command' },
      { kind: 'result', text: 'done-command' },
      { kind: 'agent', text: 'Finished the fake turn.' },
    ]);
    expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length);
    expect(entries.every((e) => e.id.startsWith(`${SESSION}:`))).toBe(true);
    expect(entries[1]?.call).toBe(entries[2]?.call);
    expect(entries[1]?.at).toBe('2026-12-30T10:48:57.012Z');
  });

  it('a call that did not succeed shows its error', async () => {
    await writeFile(
      session,
      row('e1', 'tool.execution_complete', { toolCallId: 'c1', success: false, error: { message: 'denied' } }),
    );
    send();
    expect(bare(await sent())).toEqual([{ kind: 'result', text: 'denied', failed: true }]);
  });

  it('sends nothing twice', async () => {
    send();
    const first = (await sent()).length;
    send();
    expect(await sent()).toHaveLength(first);
  });

  it('skips an unknown record type and a broken line, and keeps the rest', async () => {
    await appendFile(
      session,
      row('x1', 'session.telemetry', { content: 'later record type' }) +
        '{broken\nnull\n' +
        row('x2', 'assistant.message', { content: 'after it' }),
    );
    send();
    const texts = (await sent()).map((e) => e.text);
    expect(texts).toContain('Finished the fake turn.');
    expect(texts.at(-1)).toBe('after it');
    expect(texts).not.toContain('later record type');
  });

  it('reads a half-written last line once it is complete', async () => {
    const line = row('h1', 'assistant.message', { content: 'whole line' });
    await appendFile(session, line.slice(0, 40));
    send();
    expect((await sent()).map((e) => e.text)).not.toContain('whole line');
    await appendFile(session, line.slice(40));
    send();
    expect((await sent()).at(-1)?.text).toBe('whole line');
  });

  it('does not show a prompt no person wrote: our own reason for one more turn and a system notice', async () => {
    const reason =
      'Before ending your turn, run `agentdesk-status done "<summary>"` if the task is complete, or `agentdesk-status needs_input "<the question>"` if you need an answer from the human. Then end your turn.';
    await writeFile(
      session,
      row('r1', 'user.message', { content: reason }) +
        row('r2', 'user.message', { content: '<system_notification>\ndone\n</system_notification>' }),
    );
    send();
    expect(await sent()).toEqual([]);
  });

  it('adds nothing of its own from a call description, the system text or the file a read returned', async () => {
    await writeFile(
      session,
      row('c1', 'system.message', { content: CANARY }) +
        row('c2', 'user.message', { content: 'go', transformedContent: CANARY }) +
        row('c3', 'tool.execution_start', {
          toolCallId: 'r1',
          toolName: 'view',
          toolTitle: CANARY,
          arguments: { path: '/workspace/repo/a.txt', description: CANARY },
        }) +
        row('c4', 'tool.execution_complete', {
          toolCallId: 'r1',
          success: true,
          result: { content: CANARY, detailedContent: CANARY },
          toolTelemetry: { properties: { command: 'view' } },
        }) +
        row('c5', 'tool.execution_start', {
          toolCallId: 'r2',
          toolName: 'task',
          arguments: { agent_type: 'x', description: CANARY, prompt: CANARY },
        }),
    );
    send();
    const entries = await sent();
    expect(entries.map((e) => e.kind)).toEqual(['user', 'tool', 'tool']);
    expect(JSON.stringify(entries)).not.toContain(CANARY);
  });

  it('a hook call reads the session log under HOME, and nothing outside it', async () => {
    transcriptStep({ transcript_path: fixture, cwd: CWD }, env());
    transcriptStep({ session_id: '../../..', cwd: CWD }, env());
    expect(await sent()).toEqual([]);
    transcriptStep({ transcript_path: session, cwd: CWD }, env());
    expect((await sent()).length).toBeGreaterThan(0);
  });

  it('cuts a very long tool name, so the line fits and the adapter ends', async () => {
    await writeFile(
      session,
      row('n1', 'tool.execution_start', { toolCallId: 'n1', toolName: 'n'.repeat(20_000), arguments: {} }),
    );
    // A child process with a limit: the loop is synchronous, so a test timeout could not stop it.
    const r = spawnSync(process.execPath, [script, 'flush'], {
      cwd: home,
      env: { PATH: process.env.PATH, ...env() },
      timeout: 3000,
    });
    expect(r.signal).toBeNull();
    expect((await sent()).map((e) => e.tool)).toEqual(['n'.repeat(128)]);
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

describe('copilot usage', () => {
  const usageRow = (usage: Record<string, unknown>) => ({ type: 'session.usage_record', id: 'r', data: { usage } });
  const accounting = { sourceSessionId: SESSION, usageId: 'u1' };

  it('gives disjoint buckets, with the cached tokens taken out of the input, and no cost', () => {
    const usage = expectConformingUsageMapper((raw) => mapUsage(raw, 's1'), {
      subsetStyle: usageRow({
        accounting,
        model: 'claude-sonnet-5.5',
        cost: 1,
        inputTokens: 4096,
        outputTokens: 500,
        cacheReadTokens: 1800,
        cacheWriteTokens: 248,
        reasoningTokens: 300,
      }),
    });
    expect(usage.id).toBe('s1:u1');
    expect(usage).not.toHaveProperty('cost');
  });

  it('gives nothing without token counts or a usable model', () => {
    const counts = { accounting, inputTokens: 1, outputTokens: 1 };
    expect(mapUsage(usageRow({ accounting, model: 'gpt-6.2-sol' }), 's')).toBeUndefined();
    expect(mapUsage(usageRow(counts), 's')).toBeUndefined();
    expect(mapUsage(usageRow({ ...counts, model: 'bad model' }), 's')).toBeUndefined();
    expect(mapUsage({ type: 'assistant.message', id: 'm', data: { usage: counts } }, 's')).toBeUndefined();
  });

  it('prints one usage line per model answer of the recorded session, adding up to its totals', async () => {
    send();
    const usage = await protocol<UsageWire>('agentdesk: usage ');
    expect(usage).toHaveLength(6);
    expect(new Set(usage.map((u) => u.id)).size).toBe(6);
    expect(usage.every((u) => u.id.startsWith(`${SESSION}:`))).toBe(true);
    expect(usage.every((u) => totalTokens(u) === 1234)).toBe(true);
    expect(usage.every((u) => !('cost' in u) && !('costUsd' in u))).toBe(true);
  });
});
