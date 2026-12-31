import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TranscriptWireEntry } from '../../../packages/contracts/src/schemas/transcript';
import { UsageWireEntry } from '../../../packages/contracts/src/schemas/usage';

const SESSION = '11111111-2222-4333-8444-555555555555';
const at = '2026-12-30T09:00:00.000Z';

/**
 * Runs a plugin's transcript adapter as the entrypoint does (`flush`) on a session log of `rows`, and returns what it
 * printed. The host drops a line its schema refuses, so each one is checked against the schema itself.
 */
function flush(plugin: string, sessionFile: string, rows: unknown[]) {
  const home = mkdtempSync(join(tmpdir(), 'transcript-wire-'));
  const file = join(home, sessionFile);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
  const out = join(home, 'out.log');
  const script = join(import.meta.dirname, '../../../plugins', plugin, 'runner/transcript.mjs');
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    AGENTDESK_STATE_DIR: join(home, '.agentdesk'),
    AGENTDESK_STATUS_OUT: out,
  };
  const run = spawnSync(process.execPath, [script, 'flush'], { cwd: home, env, timeout: 4000 });
  expect([run.status, run.signal]).toEqual([0, null]);
  const printed = readFileSync(out, 'utf8').split('\n');
  const decoded = (prefix: string): unknown[] =>
    printed
      .filter((line) => line.startsWith(prefix))
      .map((line) => JSON.parse(Buffer.from(line.split(' ')[2] ?? '', 'base64').toString('utf8')) as unknown);
  return { entries: decoded('agentdesk: transcript '), usage: decoded('agentdesk: usage ') };
}

const problems = (schema: typeof TranscriptWireEntry | typeof UsageWireEntry, values: unknown[]): string[] =>
  values.flatMap(
    (value) => schema.safeParse(value).error?.issues.map((i) => `${i.path.join('.')}: ${i.message}`) ?? [],
  );

const gemini = (rows: unknown[]) =>
  flush('gemini-cli-agent', '.gemini/tmp/repo/chats/session-a.jsonl', [{ sessionId: SESSION }, ...rows]);
const copilot = (rows: unknown[]) =>
  flush('github-copilot-cli-agent', `.copilot/session-state/${SESSION}/events.jsonl`, rows);

/** A turn with one shell call, each id as given. */
const geminiTurn = (rowId: string, callId: string, name: string) => ({
  id: rowId,
  timestamp: at,
  type: 'gemini',
  content: 'on it',
  model: 'gemini-model',
  tokens: { input: 1, output: 1 },
  toolCalls: [{ id: callId, name, args: { command: 'ls' }, status: 'success', resultDisplay: 'done' }],
});
const copilotCall = (rowId: string, callId: string, toolName: string) => [
  {
    id: `${rowId}s`,
    timestamp: at,
    type: 'tool.execution_start',
    data: { toolCallId: callId, toolName, arguments: { command: 'ls' } },
  },
  {
    id: `${rowId}e`,
    timestamp: at,
    type: 'tool.execution_complete',
    data: { toolCallId: callId, success: true, result: { content: 'done' } },
  },
];

interface Linked {
  id: string;
  kind: string;
  call?: string;
}

/** Every entry has its own id, and the call and its result name the same call. */
function expectLinked(entries: unknown[]) {
  const linked = entries as Linked[];
  expect(new Set(linked.map((e) => e.id)).size).toBe(linked.length);
  const [tool, result] = ['tool', 'result'].map((kind) => linked.find((e) => e.kind === kind));
  expect(tool?.call).toBeDefined();
  expect(result?.call).toBe(tool?.call);
}

describe('transcript wire conformance', () => {
  it('Gemini: a very long tool name still gives entries the host accepts', () => {
    const { entries } = gemini([geminiTurn('r1', 'c1', 'x'.repeat(20_000))]);
    expect(entries).toHaveLength(3);
    expect(problems(TranscriptWireEntry, entries)).toEqual([]);
  });

  it('Copilot: a very long tool name still gives entries the host accepts', () => {
    const { entries } = copilot(copilotCall('r1', 'c1', 'x'.repeat(20_000)));
    expect(entries).toHaveLength(2);
    expect(problems(TranscriptWireEntry, entries)).toEqual([]);
  });

  it('Gemini: very long ids are cut to what the host accepts, and a result stays with its call', () => {
    const { entries, usage } = gemini([
      { id: 'u'.repeat(300), timestamp: at, type: 'user', content: 'go' },
      geminiTurn('r'.repeat(300), 'c'.repeat(300), 'run_shell_command'),
    ]);
    expect(entries).toHaveLength(4);
    expect(problems(TranscriptWireEntry, entries)).toEqual([]);
    expect(usage).toHaveLength(1);
    expect(problems(UsageWireEntry, usage)).toEqual([]);
    expectLinked(entries);
  });

  it('Copilot: very long ids are cut to what the host accepts, and a result stays with its call', () => {
    const { entries, usage } = copilot([
      { id: 'u'.repeat(300), timestamp: at, type: 'user.message', data: { content: 'go' } },
      ...copilotCall('r'.repeat(300), 'c'.repeat(300), 'bash'),
      {
        id: 'm'.repeat(300),
        timestamp: at,
        type: 'session.usage_record',
        data: { usage: { model: 'copilot-model', inputTokens: 1, outputTokens: 1 } },
      },
    ]);
    expect(entries).toHaveLength(3);
    expect(problems(TranscriptWireEntry, entries)).toEqual([]);
    expect(usage).toHaveLength(1);
    expect(problems(UsageWireEntry, usage)).toEqual([]);
    expectLinked(entries);
  });

  // The host removes a half-cut secret only from an entry marked `truncated` (transcript-store.ts).
  const long = { pattern: 'x'.repeat(300) };
  const toolOf = (entries: unknown[]) => (entries as { kind: string }[]).find((e) => e.kind === 'tool');

  it('Gemini: a call whose argument text is cut says so', () => {
    const turn = geminiTurn('r1', 'c1', 'search');
    const { entries } = gemini([{ ...turn, content: '', toolCalls: [{ ...turn.toolCalls[0], args: long }] }]);
    expect(toolOf(entries)).toMatchObject({ truncated: true });
  });

  it('Copilot: a call whose argument text is cut says so', () => {
    const [start] = copilotCall('r1', 'c1', 'search');
    const { entries } = copilot([{ ...start, data: { ...start?.data, arguments: long } }]);
    expect(toolOf(entries)).toMatchObject({ truncated: true });
  });
});
