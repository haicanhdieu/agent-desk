import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const script = join(import.meta.dirname, '..', 'transcript.mjs');
const fixture = join(import.meta.dirname, 'fixtures', 'codex-transcript', 'session.jsonl');

describe('codex usage', () => {
  it('prints no usage line: the Codex session log carries no priced usage, so the transcript adapter reports none', async () => {
    const home = await mkdtemp(join(tmpdir(), 'codex-usage-'));
    const dir = join(home, '.codex', 'sessions', '2026', '11', '25');
    await mkdir(dir, { recursive: true });
    const withTokens =
      (await readFile(fixture, 'utf8')) +
      `${JSON.stringify({ timestamp: '2026-01-01T00:00:09.000Z', ordinal: 40, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 10, output_tokens: 5 } } } })}\n`;
    await writeFile(join(dir, 'rollout-2026-11-25T08-15-54-00000000-0000-7000-8000-000000000001.jsonl'), withTokens);
    const out = join(home, 'out.log');
    const r = spawnSync(process.execPath, [script, 'flush'], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: home,
        AGENTDESK_STATE_DIR: join(home, '.agentdesk'),
        AGENTDESK_STATUS_OUT: out,
      },
    });
    expect(r.status).toBe(0);
    const lines = (await readFile(out, 'utf8')).split('\n').filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter((l) => l.startsWith('agentdesk: usage'))).toEqual([]);
  });
});
