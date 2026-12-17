import { describe, expect, it } from 'vitest';
import type { TranscriptWireEntry } from '@agentdesk/contracts';
import { toTranscriptRow } from '../src/activities/transcript-store';

const NOW = new Date('2026-11-19T12:00:00.000Z');

describe('toTranscriptRow trusts the adapter truncated flag', () => {
  it('does not treat a tool summary as cut because of its length or tool name', () => {
    const long = `${'y '.repeat(95)}ghs_AAAAAAAAAA`.slice(0, 200);
    expect(long.length).toBe(200);
    const entry: TranscriptWireEntry = { id: 't:0', kind: 'tool', tool: 'Other', text: long };
    const row = toTranscriptRow(entry, [], NOW);
    expect(row.truncated).toBe(false);
    expect(row.text).toBe(long);
  });

  it('marks the row truncated and drops the cut tail when the adapter says so, for any tool', () => {
    const cut = `${'word '.repeat(10)}sk-ant-ABCDEFGH`;
    for (const tool of ['Bash', 'Other']) {
      const row = toTranscriptRow({ id: 't:0', kind: 'tool', tool, text: cut, truncated: true }, [], NOW);
      expect(row.truncated).toBe(true);
      expect(row.text).toBe('word '.repeat(10).trimEnd());
    }
  });
});
