import { mockDb } from '@/mocks/msw/db';

/**
 * The mock runs' idle deadlines are fixed dates, long past on the real clock, so the run page would show the
 * last-minute countdown. Call in `beforeEach` to give every waiting or done run a full idle period from now.
 */
export function idleDeadlinesAhead(): void {
  for (const run of mockDb.state.runs) {
    if (run.idleEndsAt !== null) {
      run.idleEndsAt = new Date(Date.now() + run.idleEndSeconds * 1000).toISOString();
    }
  }
}
