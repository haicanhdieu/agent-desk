// The slot request against a gate that cannot be read, on the time-skipping server: the retries, the 15-minute limit
// and a cancel during them are the server's doing, so the in-process runtime cannot show them. Each history is replayed.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkflowHandle } from '@temporalio/client';
import * as signals from '../src/workflows/signals';
import {
  cancelRun,
  count,
  env,
  gateForgot,
  newRun,
  replayHistory,
  sleepReal,
  start,
  startHarness,
  state,
  statuses,
  stopHarness,
  waitPhase,
  type Script,
} from './helpers/run-workflow-harness';

// A server per case: these skip so much server time that the next case would meet the gate at the end of its own limit.
beforeEach(startHarness, 240_000);

afterEach(stopHarness);

const MINUTE_MS = 60_000;

/** Skips server time, a few seconds at a go, until the predicate holds. */
async function skipTo(pred: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 300; i += 1) {
    if (pred()) return;
    await env.sleep(5_000);
    await sleepReal(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** How long the run lasted on the server's clock. */
async function timeToResult(h: WorkflowHandle) {
  const out = await h.result();
  const { startTime, closeTime } = await h.describe();
  if (!closeTime) throw new Error('the run has no close time');
  return { out, ms: closeTime.getTime() - startTime.getTime() };
}

describe('a slot request against a gate that cannot be read', () => {
  it('starts the run when the gate answers after more than 5 failed tries', async () => {
    const s = newRun();
    s.slotFailures = 7;
    const h = await start(s);
    await skipTo(() => count(s, 'followPodLogs') === 1, 'the pod to start');
    expect(count(s, 'requestSlot')).toBe(8);
    s.logs.resolve({ exitCode: 0 });
    expect((await h.result()).status).toBe('succeeded');
    await replayHistory('run-slot-retry-success', h);
  }, 120_000);

  it('fails the run after about 15 minutes and lets go of the slot', async () => {
    const s = newRun();
    s.slotFailures = Infinity;
    const h = await start(s);
    const { out, ms } = await timeToResult(h);
    expect(out.status).toBe('failed');
    expect(ms).toBeGreaterThanOrEqual(13 * MINUTE_MS);
    expect(ms).toBeLessThanOrEqual(15 * MINUTE_MS + 5_000);
    expect(count(s, 'requestSlot')).toBeGreaterThan(5);
    expect(count(s, 'createRunSecretAndJob')).toBe(0);
    await gateForgot(s);
    await replayHistory('run-slot-retry-give-up', h);
  }, 120_000);

  /** A run parked on a question, with its session kept for a day. */
  async function parkedRun(): Promise<{ s: Script; h: WorkflowHandle }> {
    const s = newRun({ idleEndSeconds: 1 });
    s.parkKeepSeconds = 24 * 3600;
    const h = await start(s);
    await s.logsStarted.promise;
    await h.signal(signals.agentState, 'needs_input');
    await waitPhase(h, 'parked');
    return { s, h };
  }

  it('gives up a resume after about 15 minutes and keeps the run parked', async () => {
    const { s, h } = await parkedRun();
    const asked = count(s, 'requestSlot');
    s.slotFailures = Infinity;
    const from = await env.currentTimeMs();
    expect(await h.executeUpdate(signals.resumeRun)).toEqual({ accepted: true });
    await skipTo(() => count(s, 'restoreParked') === 1, 'the parked state to be restored');
    expect((await env.currentTimeMs()) - from).toBeGreaterThanOrEqual(13 * MINUTE_MS);
    await waitPhase(h, 'parked');
    expect(count(s, 'requestSlot') - asked).toBeGreaterThan(5);
    expect(count(s, 'createRunSecretAndJob')).toBe(1);
    expect(count(s, 'deleteRunVolume')).toBe(0);
    await cancelRun(h);
    expect((await h.result()).status).toBe('cancelled');
    await replayHistory('run-slot-retry-resume', h);
  }, 120_000);

  it('a cancel between two tries stops the retries and ends the run cancelled', async () => {
    const s = newRun();
    s.slotFailures = Infinity;
    const h = await start(s);
    await skipTo(() => count(s, 'requestSlot') >= 6, 'six tries');
    expect((await state(h)).phase).toBe('waiting_slot');
    await h.signal(signals.cancel);
    expect((await h.result()).status).toBe('cancelled');
    const asked = count(s, 'requestSlot');
    await env.sleep(3 * MINUTE_MS);
    expect(count(s, 'requestSlot')).toBe(asked);
    expect(statuses(s)).toEqual(['cancelled']);
    await replayHistory('run-slot-retry-cancel', h);
  }, 120_000);
});
