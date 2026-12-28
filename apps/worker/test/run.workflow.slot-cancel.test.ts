// A cancel while a slot request is being tried and that try then fails. The time-skipping server never records the end
// of such an activity, so this case runs on the local dev server.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as signals from '../src/workflows/signals';
import {
  count,
  deferred,
  gateForgot,
  newRun,
  replayHistory,
  start,
  startDevServerHarness,
  statuses,
  stopHarness,
  waitFor,
} from './helpers/run-workflow-harness';

beforeAll(startDevServerHarness, 240_000);

afterAll(stopHarness);

describe('a cancel during a slot request', () => {
  it('ends the run cancelled, not failed, when the try then fails', async () => {
    const s = newRun();
    const hold = deferred<void>();
    s.slotHold = hold;
    const h = await start(s);
    await waitFor(() => count(s, 'requestSlot') === 1, 'the slot request');
    await h.signal(signals.cancel);
    await waitFor(async () => {
      const events = (await h.fetchHistory()).events ?? [];
      return events.some((e) => e.activityTaskCancelRequestedEventAttributes);
    }, 'the cancel to reach the request');
    hold.reject(new Error('resource gate did not settle'));
    expect((await h.result()).status).toBe('cancelled');
    expect(count(s, 'requestSlot')).toBe(1);
    expect(statuses(s)).toEqual(['cancelled']);
    await gateForgot(s);
    await replayHistory('run-slot-retry-cancel-in-flight', h);
  }, 60_000);
});
