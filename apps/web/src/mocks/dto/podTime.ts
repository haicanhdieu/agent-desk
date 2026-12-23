import type { RunDto } from '@agentdesk/contracts';

const LIVE: readonly RunDto['status'][] = ['starting', 'running', 'idle', 'done'];

/**
 * The pod time a fixture run would have (it replaces what the run carried): a run with a pod up started it at `startedAt`; a run whose pod stopped had one
 * pod, up until it paused or finished.
 */
export function withPodTime<T extends RunDto>(run: T): T {
  if (run.startedAt === null) return run;
  if (LIVE.includes(run.status)) return { ...run, podStartedAt: run.startedAt };
  const stop = run.status === 'paused' ? run.pausedAt : (run.finishedAt ?? run.pausedAt);
  if (stop === null) return { ...run, podStartedAt: null };
  const seconds = Math.max(0, Math.floor((Date.parse(stop) - Date.parse(run.startedAt)) / 1000));
  return { ...run, podStartedAt: null, podSeconds: seconds, lastPodSeconds: seconds };
}
