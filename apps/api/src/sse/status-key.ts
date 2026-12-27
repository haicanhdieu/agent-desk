import type { RunStatusEvent } from '@agentdesk/contracts';

/**
 * Two status frames with the same key are the same frame: only a change in one of these is worth sending. The pausing
 * state (`sessionEndingAt`), the pause reason, the reopened flag, the idle deadline, the Keep session presses left and
 * the blocked site count change without a status or seq change, so they are part of the key.
 */
export function statusFrameKey(s: RunStatusEvent): string {
  return JSON.stringify([
    s.status,
    s.seq,
    s.exitCode,
    s.failureReason,
    s.sessionEndingAt,
    s.pauseReason,
    s.reopenedAt,
    s.idleEndsAt,
    s.sessionExtensionsLeft,
    s.blockedSiteCount,
  ]);
}
