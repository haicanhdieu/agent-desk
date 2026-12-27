import {
  AGENT_AUTO_RESUME_MAX_DEFAULT,
  AGENT_AUTO_RESUME_MAX_MAX,
  AGENT_DONE_KEEP_SECONDS_DEFAULT,
  AGENT_DONE_KEEP_SECONDS_MAX,
  AGENT_IDLE_END_SECONDS_MAX,
  AGENT_IDLE_END_SECONDS_MIN,
  AGENT_PAUSED_KEEP_SECONDS_MAX,
  AGENT_PAUSED_KEEP_SECONDS_MIN,
  AGENT_TIMEOUT_SECONDS_MAX,
  AGENT_TIMEOUT_SECONDS_MIN,
  PROJECT_KEPT_DONE_SESSIONS_MAX,
  UpdateProjectRequest,
  type ProjectDto,
  type ProjectResources,
} from '@agentdesk/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useBlocker } from '@tanstack/react-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { LimitsCardId, LimitsDraft, LimitsField, LimitsPaneProps, ResourceSummaryProps } from '@/components';
import { splitSeconds, type TimeUnit } from '@/ds';
import { timeWords, type LimitValues } from '@/screens';
import { api } from '../api';
import { isOrgMismatch, ORG_SWITCHED_MESSAGE } from '../auth/orgResync';
import { projectsListKey, projectsQueries } from '../projects/queries';
import { fieldErrorsFromProblem } from './problem';

// The Limits page: what the project saved, what a person types in a pane, and the one PATCH of what they changed.

/** The limit fields of `UpdateProjectRequest`: every limit is project-wide. */
export type LimitsRequest = Pick<UpdateProjectRequest, keyof LimitValues>;

export function limitValuesOf(project: ProjectDto): LimitValues {
  return {
    maxRunsPerTicket: project.maxRunsPerTicket,
    timeoutSeconds: project.timeoutSeconds,
    autoRequeue: project.autoRequeue,
    idleEndSeconds: project.idleEndSeconds,
    autoResumeMax: project.autoResumeMax,
    pausedKeepSeconds: project.pausedKeepSeconds,
    doneKeepSeconds: project.doneKeepSeconds,
    keptDoneSessionsMax: project.keptDoneSessionsMax,
  };
}

const UNITS = {
  timeoutSeconds: ['minutes', 'hours', 'days'],
  idleEndSeconds: ['seconds', 'minutes'],
  pausedKeepSeconds: ['minutes', 'hours', 'days'],
  doneKeepSeconds: ['minutes', 'hours', 'days'],
} as const satisfies Record<string, readonly TimeUnit[]>;

const UNIT_SECONDS: Record<TimeUnit, number> = { seconds: 1, minutes: 60, hours: 3600, days: 86400 };

// What a setting gets when it is turned on again. Two of them have no constant in the contracts.
const RUNS_PER_TICKET_DEFAULT = 5;
const KEPT_SESSIONS_DEFAULT = 10;

export function limitsDraftOf(v: LimitValues): LimitsDraft {
  const time = (seconds: number, field: keyof typeof UNITS) => splitSeconds(seconds, UNITS[field]);
  const count = (n: number, fallback: number) => ({ on: n > 0, value: String(n > 0 ? n : fallback) });
  return {
    maxRunsPerTicket: count(v.maxRunsPerTicket, RUNS_PER_TICKET_DEFAULT),
    timeoutSeconds: time(v.timeoutSeconds, 'timeoutSeconds'),
    autoRequeue: v.autoRequeue,
    idleEndSeconds: time(v.idleEndSeconds, 'idleEndSeconds'),
    autoResumeMax: count(v.autoResumeMax, AGENT_AUTO_RESUME_MAX_DEFAULT),
    pausedKeepSeconds: time(v.pausedKeepSeconds, 'pausedKeepSeconds'),
    doneKeepSeconds: {
      on: v.doneKeepSeconds > 0,
      ...time(v.doneKeepSeconds || AGENT_DONE_KEEP_SECONDS_DEFAULT, 'doneKeepSeconds'),
    },
    keptDoneSessionsMax: count(v.keptDoneSessionsMax, KEPT_SESSIONS_DEFAULT),
  };
}

// The allowed values, from the contracts. For a setting that can be off or without a limit, the API also takes 0,
// which the pane writes with its switch or choice: the lowest number a person types is then 1 (1 minute for a time).
const RUNS_PER_TICKET_MAX = UpdateProjectRequest.shape.maxRunsPerTicket.unwrap().maxValue ?? Number.MAX_SAFE_INTEGER;
const DONE_KEEP_SECONDS_LEAST = UNIT_SECONDS.minutes;

const BOUNDS: Record<LimitsField, { min: number; max: number }> = {
  maxRunsPerTicket: { min: 1, max: RUNS_PER_TICKET_MAX },
  timeoutSeconds: { min: AGENT_TIMEOUT_SECONDS_MIN, max: AGENT_TIMEOUT_SECONDS_MAX },
  idleEndSeconds: { min: AGENT_IDLE_END_SECONDS_MIN, max: AGENT_IDLE_END_SECONDS_MAX },
  autoResumeMax: { min: 1, max: AGENT_AUTO_RESUME_MAX_MAX },
  pausedKeepSeconds: { min: AGENT_PAUSED_KEEP_SECONDS_MIN, max: AGENT_PAUSED_KEEP_SECONDS_MAX },
  doneKeepSeconds: { min: DONE_KEEP_SECONDS_LEAST, max: AGENT_DONE_KEEP_SECONDS_MAX },
  keptDoneSessionsMax: { min: 1, max: PROJECT_KEPT_DONE_SESSIONS_MAX },
};

const timeRange = (field: LimitsField) => `${timeWords(BOUNDS[field].min)} to ${timeWords(BOUNDS[field].max)}`;
const countRange = (field: LimitsField) => `${BOUNDS[field].min} to ${BOUNDS[field].max}`;

export const LIMITS_RANGES: LimitsPaneProps['ranges'] = {
  maxRunsPerTicket: countRange('maxRunsPerTicket'),
  timeoutSeconds: timeRange('timeoutSeconds'),
  idleEndSeconds: timeRange('idleEndSeconds'),
  autoResumeMax: countRange('autoResumeMax'),
  pausedKeepSeconds: timeRange('pausedKeepSeconds'),
  doneKeepSeconds: timeRange('doneKeepSeconds'),
  keptDoneSessionsMax: `${BOUNDS.keptDoneSessionsMax.min} or more`,
};

const timeMessage = (field: LimitsField) => `Enter a time from ${LIMITS_RANGES[field]}.`;
const countMessage = (field: LimitsField) => `Enter a whole number from ${LIMITS_RANGES[field]}.`;

export const LIMITS_MESSAGES: Record<LimitsField, string> = {
  maxRunsPerTicket: countMessage('maxRunsPerTicket'),
  timeoutSeconds: timeMessage('timeoutSeconds'),
  idleEndSeconds: timeMessage('idleEndSeconds'),
  autoResumeMax: countMessage('autoResumeMax'),
  pausedKeepSeconds: timeMessage('pausedKeepSeconds'),
  doneKeepSeconds: timeMessage('doneKeepSeconds'),
  keptDoneSessionsMax: `Enter a whole number, ${LIMITS_RANGES.keptDoneSessionsMax}.`,
};

// "1 or more" reads wrong for a number that is too big, so that one says the maximum.
const TOO_MANY_KEPT = `Enter a whole number, at most ${BOUNDS.keptDoneSessionsMax.max}.`;

/** A typed time in seconds; NaN when it is not a number of whole seconds. */
function secondsOf({ value, unit }: { value: string; unit: TimeUnit }): number {
  const text = value.trim();
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(text)) return NaN;
  const seconds = Number(text) * UNIT_SECONDS[unit];
  return Math.abs(seconds - Math.round(seconds)) < 1e-6 ? Math.round(seconds) : NaN;
}

const wholeOf = (value: string): number => (/^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN);

/**
 * What a field would send: its number (NaN when what is typed is not one), 0 for off or no limit, and undefined for a
 * field its switch hides.
 */
function typedValue(draft: LimitsDraft, field: LimitsField): number | undefined {
  switch (field) {
    case 'maxRunsPerTicket':
    case 'autoResumeMax':
      return draft[field].on ? wholeOf(draft[field].value) : 0;
    case 'keptDoneSessionsMax':
      if (!draft.doneKeepSeconds.on) return undefined;
      return draft[field].on ? wholeOf(draft[field].value) : 0;
    case 'doneKeepSeconds':
      return draft[field].on ? secondsOf(draft[field]) : 0;
    default:
      return secondsOf(draft[field]);
  }
}

/** True when the field is off or without a limit: there is no number to check. */
function isOff(draft: LimitsDraft, field: LimitsField): boolean {
  const typed = draft[field];
  return 'on' in typed && !typed.on;
}

const PANE_FIELDS: Record<LimitsCardId, readonly LimitsField[]> = {
  fresh: ['maxRunsPerTicket'],
  live: ['timeoutSeconds', 'idleEndSeconds', 'autoResumeMax'],
  saved: ['pausedKeepSeconds', 'doneKeepSeconds', 'keptDoneSessionsMax'],
};

export interface LimitsCheck {
  /** Only the changed fields of the pane; empty while something is wrong. */
  body: LimitsRequest;
  errors: Partial<Record<LimitsField, string>>;
  /** Something differs from what the pane opened with. */
  changed: boolean;
  canSave: boolean;
}

/** Judges what a pane holds against the values it opened with. */
export function limitsCheck(card: LimitsCardId, draft: LimitsDraft, saved: LimitValues): LimitsCheck {
  const errors: Partial<Record<LimitsField, string>> = {};
  const body: LimitsRequest = {};
  for (const field of PANE_FIELDS[card]) {
    const value = typedValue(draft, field);
    if (value === undefined) continue;
    const { min, max } = BOUNDS[field];
    if (!isOff(draft, field) && !(value >= min && value <= max)) {
      errors[field] = field === 'keptDoneSessionsMax' && value > max ? TOO_MANY_KEPT : LIMITS_MESSAGES[field];
    }
    if (!Object.is(value, saved[field])) body[field] = value;
  }
  if (card === 'live' && draft.autoRequeue !== saved.autoRequeue) body.autoRequeue = draft.autoRequeue;
  const changed = Object.keys(body).length > 0;
  const right = Object.keys(errors).length === 0;
  return { body: right ? body : {}, errors, changed, canSave: changed && right };
}

/** The capacity card: the project's figures and the state of that read. */
export interface LimitsCapacity {
  summary: ResourceSummaryProps;
  /** The platform total is not set: runs wait. */
  platformUnset?: boolean;
}

export function capacityOf(args: {
  resources: { status: 'pending' | 'error' | 'success'; data?: ProjectResources };
  onRetry(): void;
}): LimitsCapacity {
  const { resources, onRetry } = args;
  const data = resources.status === 'success' ? resources.data : undefined;
  if (data === undefined) {
    return { summary: { figures: null, state: resources.status === 'error' ? 'error' : 'loading', onRetry } };
  }
  const { platformUnset, ...figures } = data;
  const noLimits =
    figures.cpu.guaranteed === 0 &&
    figures.cpu.maximum === 0 &&
    figures.memory.guaranteed === 0 &&
    figures.memory.maximum === 0;
  return {
    summary: platformUnset
      ? { figures: null, state: 'unset', onRetry }
      : noLimits
        ? { figures: null, state: 'empty', onRetry }
        : { figures, state: 'ready', onRetry },
    ...(platformUnset && { platformUnset: true }),
  };
}

/** problem+json pointers of the limits request. */
const POINTERS: Record<string, LimitsField> = {
  '/maxRunsPerTicket': 'maxRunsPerTicket',
  '/timeoutSeconds': 'timeoutSeconds',
  '/idleEndSeconds': 'idleEndSeconds',
  '/autoResumeMax': 'autoResumeMax',
  '/pausedKeepSeconds': 'pausedKeepSeconds',
  '/doneKeepSeconds': 'doneKeepSeconds',
  '/keptDoneSessionsMax': 'keptDoneSessionsMax',
};

export const NOT_SAVED = 'Not saved. Something went wrong. Try again.';

/** How long after the last keystroke a field is judged. */
const CHECK_AFTER_MS = 600;

const EDIT_LABEL: Record<LimitsCardId, string> = {
  fresh: 'Edit new runs',
  live: 'Edit live runs',
  saved: 'Edit saved sessions',
};

interface Editing {
  projectId: string;
  card: LimitsCardId;
  /** The values the pane opened with: what a save is compared with. */
  saved: LimitValues;
  draft: LimitsDraft;
  /** The fields judged so far; a message only shows at one of these. */
  checked: ReadonlySet<LimitsField>;
  /** The server's messages from a refused save. */
  refused: Partial<Record<LimitsField, string>>;
  failure?: string | undefined;
}

export interface LimitsPanes {
  onEdit: ((card: LimitsCardId) => void) | undefined;
  pane: LimitsPaneProps | undefined;
  discard: { onKeep(): void; onDiscard(): void } | undefined;
}

/**
 * The one open Edit pane of the Limits page: its draft, its checks, its save and the "Discard changes?" question for
 * every way out. `active` is false while another destination of the route is shown.
 */
export function useLimitsPanes(
  org: string,
  project: ProjectDto,
  { active, mayEdit, onSaved }: { active: boolean; mayEdit: boolean; onSaved(): void },
): LimitsPanes {
  const qc = useQueryClient();
  const [state, setState] = useState<Editing>();
  // Another destination and another project's address keep this component: the pane must not follow them.
  if (state && (!active || state.projectId !== project.id)) setState(undefined);
  const editing = active && mayEdit && state?.projectId === project.id ? state : undefined;
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const [discarding, setDiscarding] = useState<{ go(): void }>();
  const [focusRequest, setFocusRequest] = useState<{ card: LimitsCardId }>();
  const timers = useRef(new Map<LimitsField, ReturnType<typeof setTimeout>>());

  const stopTimers = useCallback(() => {
    for (const timer of timers.current.values()) clearTimeout(timer);
    timers.current.clear();
  }, []);
  useEffect(() => stopTimers, [stopTimers]);
  useEffect(() => {
    if (focusRequest) {
      document.querySelector<HTMLElement>(`button[aria-label="${EDIT_LABEL[focusRequest.card]}"]`)?.focus();
    }
  }, [focusRequest]);

  const check = editing && limitsCheck(editing.card, editing.draft, editing.saved);
  const dirty = check?.changed === true;

  const drop = () => {
    stopTimers();
    setDiscarding(undefined);
    setState(undefined);
  };
  /** Closes the pane and gives the focus back to its card's Edit button. */
  const close = () => {
    if (editing) setFocusRequest({ card: editing.card });
    drop();
  };
  const open = (card: LimitsCardId) => {
    stopTimers();
    const saved = limitValuesOf(project);
    const draft = limitsDraftOf(saved);
    // A saved value can be outside what the field allows (the API takes it): say so at once, or Save stays off unexplained.
    const checked = new Set(Object.values(POINTERS).filter((field) => field in limitsCheck(card, draft, saved).errors));
    setState({ projectId: project.id, card, saved, draft, checked, refused: {} });
  };
  /** Runs `go` now, or after the person agrees to drop what they changed. */
  const unlessDirty = (go: () => void) => (dirty ? setDiscarding({ go }) : go());

  const judge = (field: LimitsField) =>
    setState((prev) => prev && { ...prev, checked: new Set([...prev.checked, field]) });
  const change = (next: Partial<LimitsDraft>) => {
    const fields = Object.values(POINTERS).filter((field) => field in next);
    setState((prev) => {
      if (!prev) return prev;
      const refused = { ...prev.refused };
      for (const field of fields) delete refused[field];
      return { ...prev, draft: { ...prev.draft, ...next }, refused, failure: undefined };
    });
    for (const field of fields) {
      clearTimeout(timers.current.get(field));
      timers.current.set(
        field,
        setTimeout(() => judge(field), CHECK_AFTER_MS),
      );
    }
  };

  const save = async () => {
    if (!editing || !check?.canSave || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setState((prev) => prev && { ...prev, refused: {}, failure: undefined });
    try {
      const saved = await api.projects.update({ params: { projectId: editing.projectId }, body: check.body });
      qc.setQueryData(projectsQueries.detail(org, editing.projectId).queryKey, saved);
      void qc.invalidateQueries({ queryKey: projectsListKey(org) });
      setFocusRequest({ card: editing.card });
      drop();
      onSaved();
    } catch (e) {
      const problem = fieldErrorsFromProblem(e, POINTERS);
      const refused: Partial<Record<LimitsField, string>> = {};
      for (const field of PANE_FIELDS[editing.card]) {
        const message = problem.fields[field];
        if (message !== undefined) refused[field] = message;
      }
      const atField = Object.keys(refused).length > 0 && problem.form === undefined;
      const failure = atField ? undefined : isOrgMismatch(e) ? ORG_SWITCHED_MESSAGE : NOT_SAVED;
      setState((prev) => prev && { ...prev, refused, failure });
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  // A menu item, a link or browser Back: another page, or another destination of this route.
  const leaving = useBlocker({
    shouldBlockFn: ({ current, next }) =>
      current.pathname !== next.pathname || tabOf(current.search) !== tabOf(next.search),
    disabled: !dirty,
    withResolver: true,
  });
  // While a save is in flight nothing is asked: the way out waits. Once saved it goes on by itself; a save that
  // failed leaves the change unsaved, and then the question is asked.
  useEffect(() => {
    if (leaving.status === 'blocked' && !saving && !dirty) leaving.proceed();
  }, [leaving, saving, dirty]);
  const discard =
    leaving.status === 'blocked' && !saving && dirty
      ? {
          // Back can arrive while the pane's own question is open: one answer closes both.
          onKeep: () => {
            setDiscarding(undefined);
            leaving.reset();
          },
          onDiscard: () => {
            drop();
            leaving.proceed();
          },
        }
      : discarding && dirty
        ? {
            onKeep: () => setDiscarding(undefined),
            onDiscard: () => {
              setDiscarding(undefined);
              discarding.go();
            },
          }
        : undefined;

  const shown: Partial<Record<LimitsField, string>> = { ...editing?.refused };
  for (const field of editing?.checked ?? []) {
    const message = check?.errors[field];
    if (message !== undefined) shown[field] = message;
  }

  return {
    onEdit: mayEdit
      ? (card) => {
          if (editing?.card === card || inFlight.current) return;
          unlessDirty(() => open(card));
        }
      : undefined,
    pane: editing && {
      card: editing.card,
      draft: editing.draft,
      ranges: LIMITS_RANGES,
      errors: shown,
      error: editing.failure,
      canSave: check?.canSave === true,
      saving,
      onChange: change,
      onLeave: judge,
      onSave: () => void save(),
      onClose: () => {
        if (!inFlight.current) unlessDirty(close);
      },
    },
    discard,
  };
}

/** The destination (`?tab=`) of a location's search; other routes have none. */
function tabOf(search: object): unknown {
  return 'tab' in search ? search.tab : undefined;
}
