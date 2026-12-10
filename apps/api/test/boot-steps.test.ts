import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from 'pino';
import { runBootStepsOrDefer } from '../src/bootstrap';

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;
const app = { get: () => ({}) };

function refused(): Error {
  return Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('runBootStepsOrDefer', () => {
  it('waits for the step when the database answers', async () => {
    const step = vi.fn().mockResolvedValue(undefined);
    const boot = await runBootStepsOrDefer(app, log, step);
    expect(step).toHaveBeenCalledTimes(1);
    expect(boot.deferred).toBe(false);
  });

  it('fails the boot when the step throws for any reason but an unreachable database', async () => {
    await expect(runBootStepsOrDefer(app, log, () => Promise.reject(new Error('copy failed')))).rejects.toThrow(
      'copy failed',
    );
  });

  it('serves liveness with the database unreachable, and runs the step once it answers', async () => {
    vi.useFakeTimers();
    const step = vi.fn().mockRejectedValueOnce(refused()).mockRejectedValueOnce(refused()).mockResolvedValue(undefined);
    const boot = await runBootStepsOrDefer(app, log, step, 1000);
    expect(boot.deferred).toBe(true);
    expect(step).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(step).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(step).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(step).toHaveBeenCalledTimes(3);
  });

  it('stops retrying when asked to', async () => {
    vi.useFakeTimers();
    const step = vi.fn().mockRejectedValue(refused());
    const boot = await runBootStepsOrDefer(app, log, step, 1000);
    boot.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(step).toHaveBeenCalledTimes(1);
  });

  it('keeps retrying when a retry fails for another reason', async () => {
    vi.useFakeTimers();
    const step = vi
      .fn()
      .mockRejectedValueOnce(refused())
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(undefined);
    await runBootStepsOrDefer(app, log, step, 1000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(step).toHaveBeenCalledTimes(3);
  });
});
