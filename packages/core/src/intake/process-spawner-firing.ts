import type { SpawnerPausedReason, SpawnerTriggerType } from '@agentdesk/contracts';
import type { Db, Tx } from '@agentdesk/db';
import type { IntakeLogger } from './start-run';

/** One firing of a spawner: a schedule tick (`scheduledFor` set) or a Run now press (`actorUserId` set). */
export interface SpawnerFiringInput {
  orgId: string;
  projectId: string;
  spawnerId: string;
  scheduledFor: Date | null;
  source: 'schedule' | 'manual';
  /** The presser, for Run now only. */
  actorUserId?: string;
}

export type SpawnerFiringOutcome =
  | { outcome: 'started'; runId: string }
  | { outcome: 'skipped'; reason: 'gone' | 'off' | 'not_schedule' | 'active_run' }
  | { outcome: 'paused'; reason: SpawnerPausedReason }
  | { outcome: 'duplicate' };

export interface SpawnerFiringDeps {
  db: Db;
  /** Called after the run row is committed. */
  startRun: (orgId: string, runId: string) => Promise<void>;
  log?: IntakeLogger;
}

const NOT_IMPLEMENTED = 'not implemented: replaced by Task 4';

/** Placeholder: Task 4 starts the ticketless run. */
export function processSpawnerFiring(
  _deps: SpawnerFiringDeps,
  _input: SpawnerFiringInput,
): Promise<SpawnerFiringOutcome> {
  return Promise.reject(new Error(NOT_IMPLEMENTED));
}

/** Placeholder: Task 4 decides why a spawner cannot run. */
export function spawnerPauseReason(
  _tx: Tx,
  _s: { orgId: string; projectId: string; triggerType: SpawnerTriggerType; ownerUserId: string | null },
): Promise<SpawnerPausedReason | null> {
  return Promise.reject(new Error(NOT_IMPLEMENTED));
}
