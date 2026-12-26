import { describe, expect, it } from 'vitest';
import { RunTranscriptQuery, RunTranscriptResponse, TranscriptWireEntry } from './transcript';

describe('TranscriptWireEntry', () => {
  it('accepts an agent entry and a full tool entry', () => {
    expect(TranscriptWireEntry.safeParse({ id: 'a1b2:0', kind: 'agent', text: 'hi' }).success).toBe(true);
    expect(
      TranscriptWireEntry.safeParse({
        id: 'x',
        kind: 'tool',
        tool: 'Bash',
        text: 'dotnet test',
        at: '2026-11-19T14:13:00.000Z',
        truncated: true,
      }).success,
    ).toBe(true);
  });

  it('accepts a tool result, a diff result and a subagent entry', () => {
    for (const value of [
      { id: 'r1', kind: 'result', call: 'toolu_1', text: 'ok', moreLines: 12, note: '✓ • 12ms' },
      { id: 'r2', kind: 'result', call: 'toolu_1', text: '@@ -1 +1 @@\n-a\n+b', format: 'diff', failed: false },
      { id: 's1', kind: 'agent', parent: 'toolu_1', text: 'hi' },
      { id: 's2', kind: 'tool', tool: 'Bash', call: 'toolu_2', parent: 'toolu_1', text: 'ls' },
    ]) {
      expect(TranscriptWireEntry.parse(value)).toEqual(value);
    }
  });

  it.each([
    ['empty id', { id: '', kind: 'agent', text: 'a' }],
    ['id too long', { id: 'a'.repeat(129), kind: 'agent', text: 'a' }],
    ['id with space', { id: 'a b', kind: 'agent', text: 'a' }],
    ['id with slash', { id: 'a/b', kind: 'agent', text: 'a' }],
    ['unknown kind', { id: 'a', kind: 'thinking', text: 'a' }],
    ['empty tool', { id: 'a', kind: 'tool', tool: '', text: 'a' }],
    ['tool too long', { id: 'a', kind: 'tool', tool: 'a'.repeat(65), text: 'a' }],
    ['tool on a user entry', { id: 'a', kind: 'user', tool: 'Bash', text: 'a' }],
    ['call on an agent entry', { id: 'a', kind: 'agent', call: 'c1', text: 'a' }],
    ['call with a space', { id: 'a', kind: 'tool', tool: 'Bash', call: 'c 1', text: 'a' }],
    ['parent with a slash', { id: 'a', kind: 'agent', parent: 'a/b', text: 'a' }],
    ['failed on a tool entry', { id: 'a', kind: 'tool', tool: 'Bash', failed: true, text: 'a' }],
    ['format on a tool entry', { id: 'a', kind: 'tool', tool: 'Bash', format: 'diff', text: 'a' }],
    ['unknown format', { id: 'a', kind: 'result', format: 'html', text: 'a' }],
    ['moreLines on a user entry', { id: 'a', kind: 'user', moreLines: 3, text: 'a' }],
    ['moreLines of 0', { id: 'a', kind: 'result', moreLines: 0, text: 'a' }],
    ['moreLines past the column', { id: 'a', kind: 'result', moreLines: 1_000_000_001, text: 'a' }],
    ['note on an agent entry', { id: 'a', kind: 'agent', note: 'Exit code: 1', text: 'a' }],
    ['note too long', { id: 'a', kind: 'result', note: 'a'.repeat(201), text: 'a' }],
    ['bad timestamp', { id: 'a', kind: 'agent', text: 'a', at: 'yesterday' }],
  ])('rejects %s', (_name, value) => {
    expect(TranscriptWireEntry.safeParse(value).success).toBe(false);
  });

  it('text limit counts UTF-8 bytes', () => {
    const parse = (text: string) => TranscriptWireEntry.safeParse({ id: 'a', kind: 'agent', text }).success;
    expect(parse('a'.repeat(8000))).toBe(true);
    expect(parse('a'.repeat(8001))).toBe(false);
    expect(parse('é'.repeat(4000))).toBe(true);
    expect(parse('é'.repeat(4000) + 'a')).toBe(false);
  });
});

describe('RunTranscriptQuery', () => {
  it('defaults the limit to 200', () => {
    expect(RunTranscriptQuery.parse({})).toEqual({ limit: 200 });
  });
  it('coerces strings', () => {
    expect(RunTranscriptQuery.parse({ limit: '500', before: '7' })).toEqual({ limit: 500, before: 7 });
  });
  it('takes the call that started a subagent', () => {
    expect(RunTranscriptQuery.parse({ parent: 'toolu_1' })).toEqual({ parent: 'toolu_1', limit: 200 });
  });
  it.each([{ limit: 0 }, { limit: 501 }, { before: 0 }, { before: 2147483648 }, { parent: '' }, { parent: 'a/b' }])(
    'rejects %j',
    (q) => {
      expect(RunTranscriptQuery.safeParse(q).success).toBe(false);
    },
  );
});

describe('RunTranscriptResponse', () => {
  it('parses an empty page', () => {
    expect(RunTranscriptResponse.parse({ items: [], nextBefore: null })).toEqual({ items: [], nextBefore: null });
  });
});
