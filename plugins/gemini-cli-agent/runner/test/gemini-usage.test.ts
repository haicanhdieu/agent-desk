import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { totalTokens, type UsageWire } from '@agentdesk/plugin-sdk/testkit';
import { mapUsage, sendNew } from '../transcript.mjs';

const fixture = join(import.meta.dirname, 'fixtures', 'gemini-transcript', 'session.jsonl');
const SESSION = '11111111-2222-4333-8444-555555555555';

describe('gemini usage', () => {
  // The SDK's conformance sample needs a cache write count, which Gemini's log does not have, so its buckets are
  // stated here: input includes cached, output is without thoughts.
  it('gives disjoint buckets, with thoughts inside output, reported apart, and no cost', () => {
    const u = mapUsage(
      {
        id: 'm1',
        type: 'gemini',
        model: 'gemini-3.8-flash',
        tokens: { input: 3848, cached: 1800, output: 200, thoughts: 300, tool: 0, total: 4348 },
      },
      's1',
    ) as UsageWire;
    expect(u).toEqual({
      id: 's1:m1',
      model: 'gemini-3.8-flash',
      inputTokens: 2048,
      outputTokens: 500,
      cacheReadTokens: 1800,
      cacheWriteTokens: 0,
      cacheWriteLongTokens: 0,
      reasoningTokens: 300,
    });
    expect(totalTokens(u)).toBe(4348);
  });

  it('gives nothing without token counts or a usable model', () => {
    const tokens = { input: 1, output: 1 };
    expect(mapUsage({ id: 'm', type: 'gemini', model: 'gemini-3.8-flash' }, 's')).toBeUndefined();
    expect(mapUsage({ id: 'm', type: 'gemini', tokens }, 's')).toBeUndefined();
    expect(mapUsage({ id: 'm', type: 'gemini', model: 'bad model', tokens }, 's')).toBeUndefined();
    expect(mapUsage({ id: 'm', type: 'user', model: 'x', tokens }, 's')).toBeUndefined();
  });

  it('prints one usage line per model answer of the recorded session, adding up to its totals', async () => {
    const home = await mkdtemp(join(tmpdir(), 'gemini-usage-'));
    const session = join(home, 'session.jsonl');
    const out = join(home, 'out.log');
    await writeFile(session, await readFile(fixture, 'utf8'));
    sendNew({ paths: [session], stateDir: join(home, 'state'), out });
    const usage = (await readFile(out, 'utf8'))
      .split('\n')
      .filter((l) => l.startsWith('agentdesk: usage '))
      .map((l) => JSON.parse(Buffer.from(l.split(' ')[2] ?? '', 'base64').toString('utf8')) as UsageWire);
    expect(usage).toHaveLength(6);
    expect(new Set(usage.map((u) => u.id)).size).toBe(6);
    expect(usage.every((u) => u.id.startsWith(`${SESSION}:`))).toBe(true);
    expect(usage.every((u) => totalTokens(u) === 1300)).toBe(true);
    expect(usage.every((u) => !('cost' in u) && !('costUsd' in u))).toBe(true);
  });
});
