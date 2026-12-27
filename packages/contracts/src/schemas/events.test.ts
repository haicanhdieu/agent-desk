import { describe, expect, it } from 'vitest';
import { RunStatusEvent } from './events';

const event = {
  runId: '11111111-1111-4111-8111-111111111111',
  number: 1,
  status: 'idle',
  seq: 3,
  exitCode: null,
  failureReason: null,
  waitingOn: null,
  agentNote: null,
  pausedAt: null,
  sessionExpiresAt: null,
  sessionEndingAt: null,
  pauseReason: null,
  reopenedAt: null,
  idleEndsAt: '2026-12-26T10:05:00.000Z',
  sessionExtensionsLeft: 2,
  blockedSiteCount: 0,
};

describe('RunStatusEvent', () => {
  it('carries the blocked site count', () => {
    expect(RunStatusEvent.parse({ ...event, blockedSiteCount: 2 }).blockedSiteCount).toBe(2);
    const { blockedSiteCount: _c, ...without } = event;
    expect(RunStatusEvent.safeParse(without).success).toBe(false);
  });

  it('carries the idle deadline and extensions left', () => {
    expect(RunStatusEvent.parse(event)).toMatchObject({
      idleEndsAt: '2026-12-26T10:05:00.000Z',
      sessionExtensionsLeft: 2,
    });
    expect(RunStatusEvent.safeParse({ ...event, idleEndsAt: null }).success).toBe(true);
    expect(RunStatusEvent.safeParse({ ...event, sessionExtensionsLeft: 3 }).success).toBe(false);
    const { idleEndsAt: _a, ...noDeadline } = event;
    const { sessionExtensionsLeft: _b, ...noLeft } = event;
    expect(RunStatusEvent.safeParse(noDeadline).success).toBe(false);
    expect(RunStatusEvent.safeParse(noLeft).success).toBe(false);
  });
});
