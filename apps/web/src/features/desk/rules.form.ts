import {
  AgentModelId,
  CreateRuleRequest,
  nextFireTimes,
  presetToCron,
  scheduleError,
  type RuleDto,
  type RuleKind,
  type RuleTarget,
  type RuleTrigger,
  type UpdateRuleRequest,
} from '@agentdesk/contracts';
import { revalidateLogic, useField, useForm, useStore, type ValidationErrorMap } from '@tanstack/react-form';
import { useState } from 'react';
import type { NextRunsState, ScheduleDraft, SpawnerTrigger as TriggerKind } from '@/components';
import { nameOf, scheduleFromCron, scheduleToCron } from './map';
import { fieldErrorsFromProblem } from './problem';
import { useSaveRule } from './mutations';

// The spawner form: TanStack Form validated with the contract's CreateRuleRequest (Standard Schema), first on
// submit and then on every change. Server problems land on the field their JSON Pointer names, else in a form banner.

/**
 * The form's own view of a spawner: both trigger types' fields live side by side, so switching the type keeps what was
 * typed. `toCreateRequest` narrows it to one trigger and wraps its fields in the `trigger` union.
 */
export interface RuleValues {
  /** Empty on a command spawner means the command is its name. */
  name: string;
  trigger: TriggerKind;
  schedule: ScheduleDraft;
  kind: RuleKind;
  command: string;
  labelFilter: string[];
  target: RuleTarget;
  skillName: string;
  prompt: string;
  enabled: boolean;
  /** null follows the project's default agent. */
  agentId: string | null;
  /** null follows the agent's default model; '' is an unfinished Other model… (not saveable). */
  model: string | null;
  /** null follows the agent's default effort. */
  effort: string | null;
  /** null is Project default: each run starts on the project's default runner. */
  runnerId: string | null;
  /** The picked runner's name, for the sentence and the kept-runner line; not sent. */
  runnerName?: string | null;
}
/** The fields that carry a message. `cron` and `timeZone` live inside `schedule`; `agentId` has no field on screen. */
type ValueField =
  Exclude<keyof RuleValues, 'enabled' | 'kind' | 'trigger' | 'schedule' | 'runnerName'> | 'cron' | 'timeZone';
/** The fields RuleForm shows as a field with a message; `agentId` has none (its message joins the banner). */
type ScreenValueField = Exclude<ValueField, 'agentId'>;

/** The model as sent: null follows the default, else the trimmed name. */
const modelOf = (model: string | null) => (model === null ? null : model.trim());

export { scheduleFromCron, scheduleToCron };

/**
 * The draft after a change of the schedule fields: switching to Custom starts from the cron the preset stood for, so
 * the Cron field is never stale.
 */
export function syncSchedule(previous: ScheduleDraft, next: ScheduleDraft): ScheduleDraft {
  if (previous.repeats !== 'custom' && next.repeats === 'custom' && next.cron === previous.cron) {
    return { ...next, cron: scheduleToCron(previous) };
  }
  return next;
}

/** The zone a new schedule starts on: the browser's. */
export const browserTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The zones the Time zone select offers. */
export const supportedTimeZones = (): string[] => Intl.supportedValuesOf('timeZone');

/** "Mon 21 Dec, 09:00": one fire time on the zone's wall clock. */
function formatFireTime(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('weekday')} ${part('day')} ${part('month')}, ${part('hour')}:${part('minute')}`;
}

/** The next three fire times of the draft, worked out in the browser; invalid while the contract refuses the schedule. */
export function nextRunsOf(schedule: ScheduleDraft, now: Date): NextRunsState {
  const cron = scheduleToCron(schedule);
  if (scheduleError(cron, schedule.timeZone) !== null) return { kind: 'invalid' };
  const times = nextFireTimes(cron, schedule.timeZone, { now, count: 3 }).map((t) =>
    formatFireTime(t, schedule.timeZone),
  );
  return { kind: 'valid', times, timeZone: schedule.timeZone };
}

/** The trigger of the current type as the request sends it, whole. */
function triggerOf(v: RuleValues): RuleTrigger {
  return v.trigger === 'schedule'
    ? { type: 'schedule', cron: scheduleToCron(v.schedule), timeZone: v.schedule.timeZone }
    : { type: 'command', command: v.command, labelFilter: v.labelFilter, target: v.target };
}

/** The create request for the current trigger and kind; the other ones' fields are dropped. */
export function toCreateRequest(v: RuleValues, { sendRunner = true } = {}): CreateRuleRequest {
  const name = v.name.trim();
  const common = {
    trigger: triggerOf(v),
    ...(name !== '' && { name }),
    enabled: v.enabled,
    // No agentId is Project default: the API stores null and the rule follows the default agent.
    ...(v.agentId !== null && { agentId: v.agentId }),
    model: modelOf(v.model),
    effort: v.effort,
    // null is Project default. Without `setup:read` Where is locked, so a new spawner sends none (the API stores null).
    ...(sendRunner && { runnerId: v.runnerId }),
  };
  return v.kind === 'prompt'
    ? { ...common, kind: 'prompt', prompt: v.prompt }
    : { ...common, kind: 'skill', skillName: v.skillName };
}

/** RuleForm's field names (the screen's vocabulary) for each request field. */
const SCREEN_FIELD = {
  name: 'name',
  command: 'command',
  labelFilter: 'labels',
  target: 'target',
  skillName: 'skill',
  prompt: 'prompt',
  model: 'model',
  effort: 'effort',
  runnerId: 'runnerId',
  cron: 'cron',
  timeZone: 'timeZone',
} as const satisfies Record<ScreenValueField, string>;

type ScreenField = (typeof SCREEN_FIELD)[ScreenValueField] | 'minute' | 'time';
export type RuleFieldErrors = Partial<Record<ScreenField, string>>;

/** problem+json pointers into the rule request body. */
export const RULE_POINTERS: Record<string, ValueField> = {
  '/name': 'name',
  '/trigger/command': 'command',
  '/trigger/labelFilter': 'labelFilter',
  '/trigger/target': 'target',
  '/trigger/cron': 'cron',
  '/trigger/timeZone': 'timeZone',
  '/skillName': 'skillName',
  '/prompt': 'prompt',
  '/model': 'model',
  '/effort': 'effort',
  '/runnerId': 'runnerId',
  // No screen field: the message is shown in the form banner.
  '/agentId': 'agentId',
};

/** Shown under Where when the server refuses the picked runner. */
const RUNNER_GONE_MESSAGE = 'This runner no longer exists. Pick another runner or the project default before you save.';

/** The contract's own wording for a badly formed model name (it is not exported, so read from a refusal). */
const modelIdMessage = AgentModelId.safeParse('!').error?.issues[0]?.message ?? 'Check the model name.';

/** Shown for a schema issue instead of Zod's wording (server messages are shown as sent). */
const SCHEMA_MESSAGE: Record<ValueField, string> = {
  name: 'Use up to 256 characters.',
  agentId: 'Pick an agent.',
  model: modelIdMessage,
  effort: 'Pick an effort level the agent supports.',
  runnerId: 'Pick a runner.',
  command: 'Use lowercase letters, numbers and dashes, like code-build.',
  labelFilter: 'Check the labels.',
  target: 'Pick where the comment is posted.',
  skillName: 'Pick a skill.',
  prompt: 'Write what the agent should do, up to 4,000 characters.',
  cron: 'Enter a valid 5-field cron expression.',
  timeZone: 'Pick a valid time zone.',
};

/** Fields whose own message is kept as validated (empty vs. badly formed, or the schedule's specific reason). */
const OWN_MESSAGE: ReadonlySet<ValueField> = new Set(['model', 'name', 'cron', 'timeZone']);

const SCREEN_FIELDS = Object.keys(SCREEN_FIELD) as ScreenValueField[];
/** The registered form field of a message field: the schedule's two live inside `schedule`. */
const formName = (name: ValueField) =>
  name === 'cron' ? 'schedule.cron' : name === 'timeZone' ? 'schedule.timeZone' : name;

/** Shown for an empty Other model… (the contract's message would not say what is missing). */
const MODEL_REQUIRED = 'Enter a model name.';
/** Shown for a scheduled spawner with no name. */
const NAME_REQUIRED = 'Give the spawner a name.';

/** The first message in a field's error map: a server string as is, a schema issue as the friendly message. */
function messageOf(errorMap: ValidationErrorMap, field: ValueField): string | undefined {
  if (typeof errorMap.onServer === 'string') return errorMap.onServer;
  if (OWN_MESSAGE.has(field)) {
    const own = Object.values(errorMap).find((v): v is string => typeof v === 'string');
    if (own !== undefined) return own;
  }
  const schemaError = Object.values(errorMap).some((v) => v !== undefined && (!Array.isArray(v) || v.length > 0));
  return schemaError ? SCHEMA_MESSAGE[field] : undefined;
}

const isValueField = (name: unknown): name is ScreenValueField => typeof name === 'string' && name in SCREEN_FIELD;

/**
 * Validates the current kind's request with the contract schema (the form holds both kinds' fields, so the schema can't
 * be the form's own validator). Returns the first issue per field, keyed by the form field it names.
 */
export function validateRule(value: RuleValues) {
  const result = CreateRuleRequest.safeParse(toCreateRequest(value));
  if (result.success) return undefined;
  const fields: Partial<Record<ScreenValueField, string>> = {};
  for (const issue of result.error.issues) {
    // The trigger's fields live under `trigger` in the request.
    const name = issue.path[0] === 'trigger' ? issue.path[1] : issue.path[0];
    if (!isValueField(name) || name in fields) continue;
    fields[name] =
      name === 'model' && value.model?.trim() === ''
        ? MODEL_REQUIRED
        : name === 'name' && value.name.trim() === ''
          ? NAME_REQUIRED
          : issue.message;
  }
  return { fields };
}

/** `validateRule`'s result keyed by the registered form fields (the schedule's two live inside `schedule`). */
function formErrorsOf(value: RuleValues) {
  const result = validateRule(value);
  if (result === undefined) return undefined;
  const fields: Record<string, string> = {};
  for (const [name, message] of Object.entries(result.fields)) {
    if (isValueField(name)) fields[formName(name)] = message;
  }
  return { fields };
}

/** The fields of `value` that differ from `base` (labels compared by content), for a PATCH. */
export function changedFields(base: RuleValues, value: RuleValues): UpdateRuleRequest {
  const body: UpdateRuleRequest = {};
  // A switch sends kind plus the new kind's field; otherwise only the current kind's field, and only when changed.
  const switched = value.kind !== base.kind;
  if (switched) body.kind = value.kind;
  if (value.kind === 'skill') {
    if (switched || value.skillName !== base.skillName) body.skillName = value.skillName;
  } else if (switched || value.prompt !== base.prompt) body.prompt = value.prompt;
  if (value.name.trim() !== base.name.trim()) body.name = value.name.trim();
  // The trigger is sent whole, of the current type only, when its type or any of its fields changed.
  const trigger = triggerOf(value);
  if (JSON.stringify(trigger) !== JSON.stringify(triggerOf(base))) body.trigger = trigger;
  if (value.enabled !== base.enabled) body.enabled = value.enabled;
  if (value.agentId !== base.agentId) body.agentId = value.agentId;
  if (modelOf(value.model) !== base.model) body.model = modelOf(value.model);
  if (value.effort !== base.effort) body.effort = value.effort;
  // A locked Where cannot change it, so an unchanged runner is never sent and the spawner keeps its runner.
  if (value.runnerId !== base.runnerId) body.runnerId = value.runnerId;
  return body;
}

/** The form's values for a saved spawner, or for a new one (a command spawner on the browser's zone). */
export function valuesOf(initial: RuleDto | undefined, defaultSkill: string, timeZone = browserTimeZone()): RuleValues {
  const command = initial?.trigger.type === 'command' ? initial.trigger : undefined;
  const schedule = initial?.trigger.type === 'schedule' ? initial.trigger : undefined;
  return {
    name: initial ? nameOf(initial) : '',
    trigger: schedule ? 'schedule' : 'command',
    schedule: schedule
      ? scheduleFromCron(schedule.cron, schedule.timeZone)
      : scheduleFromCron(presetToCron({ repeats: 'daily', time: '09:00' }), timeZone),
    kind: initial?.kind ?? 'skill',
    command: command?.command ?? '',
    labelFilter: command?.labelFilter ?? [],
    target: command?.target ?? 'issue',
    skillName: initial?.skillName ?? defaultSkill,
    prompt: initial?.prompt ?? '',
    enabled: initial?.enabled ?? true,
    agentId: initial?.agentId ?? null,
    model: initial?.model ?? null,
    effort: initial?.effort ?? null,
    runnerId: initial?.runnerId ?? null,
    runnerName: initial?.runnerName ?? null,
  };
}

export interface RuleFormOptions {
  /** The rule being edited; none creates a rule. */
  initial?: RuleDto;
  /** The skill a new rule starts with. */
  defaultSkill?: string;
  /** The reader cannot read runners (no `setup:read`): Where is locked and a new spawner sends no runner. */
  whereLocked?: boolean;
  /** Called after the rule saved. */
  onSaved?(rule: RuleDto): void;
}

/** Every value the form carries, in the order `change` applies them. */
const VALUE_KEYS = [
  'name',
  'command',
  'labelFilter',
  'target',
  'skillName',
  'prompt',
  'model',
  'effort',
  'agentId',
  'runnerId',
  'runnerName',
  'trigger',
  'schedule',
  'kind',
  'enabled',
] as const satisfies readonly (keyof RuleValues)[];

export function useRuleForm(
  org: string,
  projectId: string,
  { initial, defaultSkill = '', whereLocked = false, onSaved }: RuleFormOptions,
) {
  const save = useSaveRule(org, projectId);
  // The form-level server message (a Banner); field messages live in each field's `onServer` error.
  const [formError, setFormError] = useState<string>();
  const defaultValues = valuesOf(initial, defaultSkill);
  // What the draft started from: an edit sends only what differs, so a row toggle made meanwhile is not reverted.
  const [base] = useState(defaultValues);
  const form = useForm({
    defaultValues,
    validationLogic: revalidateLogic(),
    validators: { onDynamic: ({ value }) => formErrorsOf(value) },
    onSubmit: async ({ value, formApi }) => {
      try {
        const rule = await save.mutateAsync(
          initial
            ? { id: initial.id, body: changedFields(base, value) }
            : { body: toCreateRequest(value, { sendRunner: !whereLocked }) },
        );
        onSaved?.(rule);
      } catch (e) {
        // The values stay as typed; only the messages change.
        const { fields, form: formMessage } = fieldErrorsFromProblem(e, RULE_POINTERS);
        for (const name of SCREEN_FIELDS) {
          // A refused runner means it was deleted meanwhile (BR-44): the form says so in its own words.
          const message = name === 'runnerId' && fields[name] !== undefined ? RUNNER_GONE_MESSAGE : fields[name];
          if (message !== undefined)
            formApi.setFieldMeta(formName(name), (prev) => ({
              ...prev,
              errorMap: { ...prev.errorMap, onServer: message },
            }));
        }
        // The agent has no field on screen, so its message joins the banner.
        setFormError([formMessage, fields.agentId].filter((m) => m !== undefined).join(' ') || undefined);
      }
    },
  });

  // Each request field is registered so form-level schema errors and server messages reach it.
  const fields = {
    name: useField({ form, name: 'name' }),
    command: useField({ form, name: 'command' }),
    labelFilter: useField({ form, name: 'labelFilter' }),
    target: useField({ form, name: 'target' }),
    skillName: useField({ form, name: 'skillName' }),
    prompt: useField({ form, name: 'prompt' }),
    model: useField({ form, name: 'model' }),
    effort: useField({ form, name: 'effort' }),
    agentId: useField({ form, name: 'agentId' }),
    runnerId: useField({ form, name: 'runnerId' }),
    runnerName: useField({ form, name: 'runnerName' }),
    cron: useField({ form, name: 'schedule.cron' }),
    timeZone: useField({ form, name: 'schedule.timeZone' }),
    trigger: useField({ form, name: 'trigger' }),
    schedule: useField({ form, name: 'schedule' }),
    kind: useField({ form, name: 'kind' }),
    enabled: useField({ form, name: 'enabled' }),
  };
  const submitting = useStore(form.store, (s) => s.isSubmitting);

  const clearServerError = (name: ValueField) => {
    if (fields[name].state.meta.errorMap.onServer !== undefined) fields[name].setErrorMap({ onServer: undefined });
  };

  // One typed setter per field (handleChange is typed per field name).
  const setField = <K extends keyof Required<RuleValues>>(name: K, value: Required<RuleValues>[K]) => {
    const setters: { [F in keyof Required<RuleValues>]: (v: Required<RuleValues>[F]) => void } = {
      name: (v) => fields.name.handleChange(v),
      command: (v) => fields.command.handleChange(v),
      labelFilter: (v) => fields.labelFilter.handleChange(v),
      target: (v) => fields.target.handleChange(v),
      skillName: (v) => fields.skillName.handleChange(v),
      prompt: (v) => fields.prompt.handleChange(v),
      model: (v) => fields.model.handleChange(v),
      effort: (v) => fields.effort.handleChange(v),
      agentId: (v) => fields.agentId.handleChange(v),
      runnerId: (v) => fields.runnerId.handleChange(v),
      runnerName: (v) => fields.runnerName.handleChange(v),
      trigger: (v) => fields.trigger.handleChange(v),
      schedule: (v) => fields.schedule.handleChange(v),
      kind: (v) => fields.kind.handleChange(v),
      enabled: (v) => fields.enabled.handleChange(v),
    };
    setters[name](value);
  };

  const errors: RuleFieldErrors = {};
  const scheduleValue = fields.schedule.state.value;
  for (const name of SCREEN_FIELDS) {
    const message = messageOf(fields[name].state.meta.errorMap, name);
    if (message === undefined) continue;
    // The cron comes from the preset's own fields unless Repeats is Custom, so the message goes under the field shown.
    const shown =
      name === 'cron' && scheduleValue.repeats !== 'custom'
        ? scheduleValue.repeats === 'hourly'
          ? 'minute'
          : 'time'
        : SCREEN_FIELD[name];
    errors[shown] = message;
  }

  return {
    values: {
      name: fields.name.state.value,
      command: fields.command.state.value,
      labelFilter: fields.labelFilter.state.value,
      target: fields.target.state.value,
      skillName: fields.skillName.state.value,
      prompt: fields.prompt.state.value,
      model: fields.model.state.value,
      effort: fields.effort.state.value,
      agentId: fields.agentId.state.value,
      runnerId: fields.runnerId.state.value,
      runnerName: fields.runnerName.state.value,
      trigger: fields.trigger.state.value,
      schedule: scheduleValue,
      kind: fields.kind.state.value,
      enabled: fields.enabled.state.value,
    } satisfies RuleValues,
    /** Sets the changed fields; a changed field drops its server message, and any change drops the form banner. */
    change(next: RuleValues) {
      const patch: Required<RuleValues> = {
        ...next,
        runnerName: next.runnerName ?? null,
        command: next.command.replace(/^\/+/, ''),
        schedule: syncSchedule(fields.schedule.state.value, next.schedule),
      };
      let changed = false;
      for (const name of VALUE_KEYS) {
        const value = patch[name];
        if (JSON.stringify(value) === JSON.stringify(fields[name].state.value)) continue;
        changed = true;
        if (name === 'schedule') {
          clearServerError('cron');
          clearServerError('timeZone');
        } else if (name !== 'enabled' && name !== 'kind' && name !== 'trigger' && name !== 'runnerName')
          clearServerError(name);
        setField(name, patch[name]);
      }
      if (changed) setFormError(undefined);
    },
    errors,
    formError,
    submitting,
    submit() {
      if (form.state.isSubmitting) return;
      for (const name of [...SCREEN_FIELDS, 'agentId'] as const) clearServerError(name);
      setFormError(undefined);
      void form.handleSubmit();
    },
  };
}
