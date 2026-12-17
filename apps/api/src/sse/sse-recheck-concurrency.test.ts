import { describe, expect, it, vi } from 'vitest';
import type { Db } from '@agentdesk/db';
import type { Config } from '../config/config.module';
import type { RunsService } from '../runs/runs.service';
import type { RunStatusListener } from './run-status-listener';
import type { SseWriter } from './sse-writer';
import { SseService } from './sse.service';

/** The recheck cap the service documents: no more than this many access checks run at once. */
const CAP = 10;

interface Internals {
  allowed: Map<SseWriter, () => Promise<boolean>>;
  recheckAll(): Promise<void>;
}

function build(): { svc: SseService; internals: Internals } {
  const config = { SSE_DRAIN_TIMEOUT_MS: 1000, SSE_SAFETY_TICK_MS: 60_000 } as Config;
  const svc = new SseService({} as Db, config, {} as RunStatusListener, {} as RunsService);
  return { svc, internals: svc as unknown as Internals };
}

describe('SSE safety recheck concurrency', () => {
  it('runs no more than the cap of access checks at once and still checks every stream', async () => {
    const { internals } = build();
    let running = 0;
    let peak = 0;
    let done = 0;
    for (let i = 0; i < CAP * 3 + 2; i++) {
      const writer = { end: vi.fn() } as unknown as SseWriter;
      internals.allowed.set(writer, async () => {
        running++;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 2));
        running--;
        done++;
        return true;
      });
    }
    await internals.recheckAll();
    expect(done).toBe(CAP * 3 + 2);
    expect(peak).toBeLessThanOrEqual(CAP);
  });

  it('ends a stream whose check is denied or throws, across batches', async () => {
    const { internals } = build();
    const writers: Array<{ end: ReturnType<typeof vi.fn> }> = [];
    for (let i = 0; i < CAP + 5; i++) {
      const writer = { end: vi.fn() };
      writers.push(writer);
      const mode = i === 0 ? 'denied' : i === CAP + 2 ? 'throws' : 'ok';
      internals.allowed.set(writer as unknown as SseWriter, async () => {
        if (mode === 'throws') throw new Error('db down');
        return mode === 'ok';
      });
    }
    await internals.recheckAll();
    const ended = writers.map((w) => w.end.mock.calls.length);
    expect(ended[0]).toBe(1);
    expect(ended[CAP + 2]).toBe(1);
    expect(ended.reduce((a, b) => a + b, 0)).toBe(2);
  });

  it('keeps checking the other streams while one check never resolves', async () => {
    const { internals } = build();
    const total = CAP * 3;
    let checked = 0;
    for (let i = 0; i < total; i++) {
      const writer = { end: vi.fn() } as unknown as SseWriter;
      internals.allowed.set(writer, async () => {
        if (i === 0) return new Promise<boolean>(() => undefined);
        await new Promise((r) => setTimeout(r, 2));
        checked++;
        return true;
      });
    }
    void internals.recheckAll();
    await new Promise((r) => setTimeout(r, 100));
    expect(checked).toBe(total - 1);
  });
});
