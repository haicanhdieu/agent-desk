// Pure run-phase decisions for RunWorkflow. Workflow-safe: no Node or I/O imports, no clocks or randomness, only type
// imports, so the same inputs always give the same answer on replay. It lives outside run.workflow.ts because workflow
// code runs in Temporal's sandbox, where coverage cannot see it; the workflow keeps only the Temporal glue.
import type { AgentState } from '@agentdesk/contracts';
import type { ParkKind } from './park';
import type { RunPhase } from './signals';

/** What the main loop reads and the signal handlers change; `phase` is the part the `state` query shows. */
export interface TurnState {
  phase: RunPhase;
  /** A finish was accepted: the session is about to end, so no signal may bring the run back to `running`. */
  finishRequested: boolean;
  /** The workflow must write `running` (the main loop does it and clears this). */
  resumePending: boolean;
  /** The workflow wrote `running` since the last turn ended. */
  wroteRunningSinceTurn: boolean;
  /** A turn ended after `running` was written: followPodLogs' `idle`/`done` may be older, so write it again. */
  idleFixPending: boolean;
}

/** The agent states, plus the legacy signals mapped onto them (`turnFinished` is `needs_input`, `resumed` is `working`). */
export type TurnEvent = AgentState;

/** True while the run sits at a turn boundary: waiting for a person, or declared done. */
export const atTurnBoundary = (phase: RunPhase): boolean => phase === 'idle' || phase === 'agent_done';

/**
 * The state after an agent state, or `undefined` when the event changes nothing (the caller then also leaves its epoch
 * alone). Rules:
 * - `needs_input` ends a running turn (`idle`); `done` ends a running turn, or an idle one (`agent_done`).
 * - `working` brings an idle or done run back to `running` and asks the workflow to write that; `waiting` (held by
 *   background tasks) moves the phase the same way but writes nothing, because followPodLogs already wrote `running`
 *   with `waitingOn` and a second write would clear it.
 * - Once a finish is requested neither of the two resumes the run.
 */
export function nextTurnState(s: TurnState, event: TurnEvent): TurnState | undefined {
  switch (event) {
    case 'needs_input':
      return turnEnded(s, 'idle');
    case 'done':
      return turnEnded(s, 'agent_done');
    case 'working':
      return resumed(s, true);
    case 'waiting':
      return resumed(s, false);
  }
}

function turnEnded(s: TurnState, next: 'idle' | 'agent_done'): TurnState | undefined {
  if (s.phase !== 'running' && !(s.phase === 'idle' && next === 'agent_done')) return undefined;
  return {
    ...s,
    phase: next,
    resumePending: false,
    wroteRunningSinceTurn: false,
    idleFixPending: s.idleFixPending || s.wroteRunningSinceTurn,
  };
}

function resumed(s: TurnState, writeRunning: boolean): TurnState | undefined {
  if (!atTurnBoundary(s.phase) || s.finishRequested) return undefined;
  return { ...s, phase: 'running', resumePending: writeRunning || s.resumePending };
}

/** The legacy `finish` signal counts only at a turn boundary; one sent while running is dropped, not deferred. */
export const acceptsLegacyFinish = (phase: RunPhase): boolean => atTurnBoundary(phase);

/** Why a `finishRun` update is refused (a message for the caller), or `undefined` when it is accepted. */
export function finishRunRejection(
  phase: RunPhase,
  ending: boolean,
  parkKind?: ParkKind,
  /** A reopened session of a succeeded run: Close session is allowed in any live phase, also while the agent works. */
  reopened = false,
): string | undefined {
  if (reopened && !ending && (phase === 'running' || atTurnBoundary(phase))) return undefined;
  if (phase === 'parked' && !ending) {
    return parkKind === 'done' ? 'This run already finished' : parkKind === 'needs_input' ? undefined : generic(phase);
  }
  if (!atTurnBoundary(phase) || ending) return generic(phase);
  return undefined;
}

const generic = (phase: RunPhase): string => `Only a run that needs you or is done can be finished (phase is ${phase})`;

/** A `finishRun` update waits for this: the session is ending, or the run was finalized before it could be. */
export const finishRunSettled = (ending: boolean, phase: RunPhase): boolean =>
  ending || phase === 'finalizing' || phase === 'done';

/** The idle timer runs only at a turn boundary with nobody attached to the terminal and no session end under way. */
export const idleTimerApplies = (phase: RunPhase, attached: number, ending: boolean): boolean =>
  !ending && atTurnBoundary(phase) && attached === 0;

/** The status to write again after a turn ended (see `idleFixPending`), or `undefined` when none applies. */
export function idleFixStatus(phase: RunPhase): 'idle' | 'done' | undefined {
  if (phase === 'idle') return 'idle';
  if (phase === 'agent_done') return 'done';
  return undefined;
}

/**
 * The final status of a run that was stopped (cancel, hard timeout) before it ended on its own. A run that had declared
 * done when the hard timer fired succeeded: it had finished its work and only nobody ended the session.
 */
export function stoppedStatus(
  stopReason: 'cancelled' | 'timed_out' | undefined,
  phaseAtTimeout: RunPhase | undefined,
): 'succeeded' | 'cancelled' | 'timed_out' {
  if (stopReason === 'timed_out' && phaseAtTimeout === 'agent_done') return 'succeeded';
  return stopReason ?? 'cancelled';
}

export interface StopSessionInput {
  phase: RunPhase;
  ending: boolean;
  finishRequested: boolean;
  stopRequested: boolean;
  /** The agent's session in the current pod reported `session_started`. */
  sessionStarted: boolean;
  /** patched('stop-session') */
  patched: boolean;
  /** The session is a reopened succeeded run: it is closed, never stopped. */
  reopened?: boolean;
}

/** Why a `stopSession` update is refused, or undefined when accepted (order: patch, ending, live phase, started). */
export function stopSessionRejection(input: StopSessionInput): string | undefined {
  if (!input.patched) return 'This run started before Stop session was available; Finish or Cancel it';
  if (input.reopened === true) return 'A reopened session can only be closed';
  if (input.ending || input.finishRequested || input.stopRequested) return 'The session is already ending';
  if (input.phase !== 'running' && !atTurnBoundary(input.phase)) return 'Only a live session can be stopped';
  if (!input.sessionStarted) return 'The agent has not started yet';
  return undefined;
}

/** Why a reply to an idle run is refused once a person has typed into it. */
export const TYPED_REPLY_REJECTION = 'A person has typed since the agent started waiting';

/** Mirrors REPLY_REFUSED_TYPED in @agentdesk/core (workflow code cannot import core); a test asserts equality. */
export const REPLY_REFUSED_TYPED = 'typed_into';

export interface ReplyRejectionInput {
  phase: RunPhase;
  /** Terminals the workflow counts as attached; 0 for a run with the idle release, where an open terminal is no activity. */
  attached: number;
  /** A person typed in the terminal since the agent started waiting (`idle-release` runs; false otherwise). */
  typedSinceIdle: boolean;
  ending: boolean;
  finishRequested: boolean;
  stopRequested: boolean;
  /** A resume (a person's, or an earlier reply) was accepted and not yet acted on. */
  resumeAccepted: boolean;
  /** What the run was doing when the session end began or when it parked; `needs_input` means it waits for an answer. */
  parkKind: ParkKind | undefined;
  /** `patched('ticket-reply')`: false for a run that started before replies existed. */
  patched: boolean;
}

/**
 * Why a ticket reply cannot be taken, or `undefined` when it can: only a run that waits for an answer takes one. That is
 * an `idle` run nobody is attached to or has typed into since it started waiting (it parks now, then resumes), a run parked on a question, or one whose idle end is
 * already under way (the resume queues behind it).
 */
export function replyRejection(input: ReplyRejectionInput): string | undefined {
  if (!input.patched) return 'This run started before ticket replies were available';
  if (input.finishRequested) return 'This run is being finished';
  if (input.stopRequested) return 'This run is being stopped';
  if (input.resumeAccepted) return 'This run is already being resumed';
  switch (input.phase) {
    case 'idle':
      if (input.attached > 0) return 'A person is attached to this run';
      return input.typedSinceIdle ? TYPED_REPLY_REJECTION : undefined;
    case 'parked':
      return input.parkKind === 'needs_input' ? undefined : 'This run is not waiting for an answer';
    case 'ending':
      return input.parkKind === 'needs_input' && !input.finishRequested
        ? undefined
        : 'This run is not waiting for an answer';
    default:
      return 'This run is not waiting for an answer';
  }
}

/** "Keep session" works at most this many times in a row (any other activity starts the count again). */
export const MAX_SESSION_EXTENSIONS = 2;

/** Why a `keepSession` update is refused, or `undefined` when it is accepted. */
export function keepSessionRejection(i: {
  /** `patched('idle-release')` */
  patched: boolean;
  phase: RunPhase;
  /** The session is ending, or is about to (a finish, stop or reply was accepted). */
  ending: boolean;
  used: number;
}): string | undefined {
  if (!i.patched) return 'This run started before Keep session was available';
  if (i.ending) return 'The session is already ending';
  if (!atTurnBoundary(i.phase)) return 'Only a waiting or done run can be kept';
  if (i.used >= MAX_SESSION_EXTENSIONS) return 'Keep session was already used twice in a row';
  return undefined;
}

/**
 * A `stopSession` update waits for the session to end for the stop (`stopSessionEnding`), or for the run to be finalized
 * or parked by something else (idle timer, lost pod) before the main loop began the stop's own end.
 */
export const stopSessionSettled = (stopEnding: boolean, phase: RunPhase): boolean =>
  finishRunSettled(stopEnding, phase) || phase === 'parked';
