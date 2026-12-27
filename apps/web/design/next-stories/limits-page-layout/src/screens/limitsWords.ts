import { splitSeconds } from '../ds';
import type { LimitsCardRow } from '../components/LimitsCard';
import type { LimitsCardId } from '../components/LimitsPane';

/** The project's limits as saved, in the API's names and units. 0 means off, or no limit. */
export interface LimitValues {
  maxRunsPerTicket: number;
  timeoutSeconds: number;
  autoRequeue: boolean;
  idleEndSeconds: number;
  autoResumeMax: number;
  pausedKeepSeconds: number;
  doneKeepSeconds: number;
  keptDoneSessionsMax: number;
}

/** One way to write a time: the largest unit that holds it exactly, days from 2 days on. */
export function timeWords(seconds: number): string {
  const { value, unit } = splitSeconds(seconds, ['seconds', 'minutes', 'hours', 'days']);
  return `${value} ${value === '1' ? unit.slice(0, -1) : unit}`;
}

/** What one card says about the saved values. The number 0 never shows. */
export function limitRows(card: LimitsCardId, v: LimitValues): LimitsCardRow[] {
  if (card === 'fresh') {
    return [
      v.maxRunsPerTicket
        ? {
            label: 'Runs per ticket',
            value: `At most ${v.maxRunsPerTicket}`,
            detail: 'Further commands on that ticket are ignored.',
          }
        : { label: 'Runs per ticket', value: 'No limit', detail: 'A ticket can start any number of runs.' },
    ];
  }
  if (card === 'live') {
    return [
      {
        label: 'Run time limit',
        value: `${timeWords(v.timeoutSeconds)}, then ${v.autoRequeue ? 'a working run keeps going' : 'the run is paused'}`,
        detail: v.autoRequeue
          ? 'It gives way when another run needs the room, and continues by itself. A run in Needs you is paused.'
          : 'Its work is saved. Press Resume to continue.',
      },
      {
        label: 'Pause after no activity',
        value: timeWords(v.idleEndSeconds),
        detail: 'A run in Needs you becomes Paused. A Done run becomes Succeeded.',
      },
      v.autoResumeMax
        ? {
            label: 'Automatic resumes after a crash',
            value: `Up to ${v.autoResumeMax} ${v.autoResumeMax === 1 ? 'time' : 'times'} in a row`,
            detail: 'After the last try the run stays Paused.',
          }
        : {
            label: 'Automatic resumes after a crash',
            value: 'Off',
            detail: 'A crashed run stays Paused until someone resumes it.',
          },
    ];
  }
  const paused = {
    label: 'Keep paused runs for',
    value: timeWords(v.pausedKeepSeconds),
    detail: 'Then the run expires and its session is deleted for good.',
  };
  if (!v.doneKeepSeconds) {
    return [paused, { label: 'Keep succeeded sessions', value: 'Off', detail: "New succeeded runs can't be reopened." }];
  }
  const kept = v.keptDoneSessionsMax;
  return [
    paused,
    {
      label: 'Keep succeeded sessions for',
      value: `${timeWords(v.doneKeepSeconds)}, ${kept ? `at most ${kept} ${kept === 1 ? 'session' : 'sessions'}` : 'no limit on the number'}`,
      detail: kept
        ? 'Whichever comes first. Until then you can reopen the run.'
        : 'Until then you can reopen the run.',
    },
  ];
}
