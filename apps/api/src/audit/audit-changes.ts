import type { AuditChange, AuditChangeField, NetworkProfile, RunnerSize } from '@agentdesk/contracts';
import { requestContext } from '../common/request-context';

export type ChangeValue = string | number | boolean | null;
export type FieldValues = Record<string, ChangeValue>;

/**
 * The explicit allowlist of fields whose old and new value may be written to an audit row, per request action
 * (`METHOD route-key`). Everything else is dropped at the writer: free text (rule prompts), ids, credentials, secrets
 * and env values are never listed. A new field needs a line here.
 */
export const AUDIT_CHANGE_ALLOWLIST: Readonly<Record<string, readonly AuditChangeField[]>> = {
  'PATCH projects.update': [
    'name',
    'triggerMode',
    'pollIntervalSeconds',
    'codeTriggerMode',
    'codePollIntervalSeconds',
    'maxRunsPerTicket',
    'timeoutSeconds',
    'pausedKeepSeconds',
    'doneKeepSeconds',
    'idleEndSeconds',
    'autoResumeMax',
    'keptDoneSessionsMax',
    'autoRequeue',
  ],
  'PATCH rules.update': [
    'name',
    'triggerType',
    'command',
    'target',
    'labelFilter',
    'cron',
    'timeZone',
    'enabled',
    'kind',
    'skillName',
    'model',
    'effort',
  ],
  'PATCH agents.update': ['name', 'accountLabel', 'model', 'maxTurns'],
  // typed entries whose writers already record before and after (numbers, levels, flags and network rules only)
  'project.runner_size.updated': ['cpuMillicores', 'memoryMiB'],
  'project.runner_network.updated': ['networkLevel', 'allowedRules', 'allowPackageManagers'],
  'resource_allocation.updated': ['cpuGuaranteed', 'cpuMaximum', 'memoryGuaranteed', 'memoryMaximum'],
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** `{ cpu: { guaranteed, maximum }, memory: {...} }` as the flat allowlisted names; null when it is not that shape. */
function flatLimits(v: unknown): Record<string, unknown> | null {
  if (!isRecord(v) || !isRecord(v['cpu']) || !isRecord(v['memory'])) return null;
  return {
    cpuGuaranteed: v['cpu']['guaranteed'],
    cpuMaximum: v['cpu']['maximum'],
    memoryGuaranteed: v['memory']['guaranteed'],
    memoryMaximum: v['memory']['maximum'],
  };
}

/** Payload key the audit writer sets next to a recorded from/to; rows without it show no change table. */
export const CHANGE_RECORDED = 'changeRecorded';

/**
 * The changes a stored payload recorded, as text for the audit view: request actions carry `{ from, to }`, the typed
 * runner-size and allocation entries `{ before, after }`. Allowlisted fields only; a row without old values (legacy,
 * or a first save) has no changes, an old value is never guessed.
 */
export function recordedChanges(action: string, payload: Record<string, unknown>): AuditChange[] {
  let before: unknown = payload['from'];
  let after: unknown = payload['to'];
  // from/to of a request row count only when the writer marked them; an older row kept the raw body
  if (before !== undefined && payload[CHANGE_RECORDED] !== true) return [];
  if (action === 'project.runner_size.updated' || action === 'project.runner_network.updated') {
    before = payload['before'];
    after = payload['after'];
  } else if (action === 'resource_allocation.updated') {
    before = flatLimits(payload['before']);
    after = flatLimits(payload['after']);
  }
  if (!isRecord(before) || !isRecord(after)) return [];
  const changed = changedFields(action, before, after);
  if (changed === null) return [];
  const text = (v: ChangeValue | undefined): string | null => (v === null || v === undefined ? null : String(v));
  // walk the typed allowlist (not Object.keys) so each field is an AuditChangeField without a cast
  return (AUDIT_CHANGE_ALLOWLIST[action] ?? [])
    .filter((field) => field in changed.to)
    .map((field) => ({ field, from: text(changed.from[field]), to: text(changed.to[field]) }));
}

function scalar(v: unknown): ChangeValue | undefined {
  if (v === undefined || v === null) return null;
  // a list of strings (label filter) is its sorted, comma-joined text, so the same labels in any order are no change
  if (Array.isArray(v)) {
    const items: unknown[] = v;
    if (!items.every((item): item is string => typeof item === 'string')) return undefined;
    return items.length === 0 ? null : [...items].sort().join(', ');
  }
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? v : undefined;
}

/** A spawner carries its trigger as one object; the audit lists its type and each setting as a field of its own. */
function flatTrigger(v: Record<string, unknown>): Record<string, unknown> {
  const t = v['trigger'];
  if (!isRecord(t)) return v;
  return {
    ...v,
    triggerType: t['type'],
    command: t['command'],
    target: t['target'],
    labelFilter: t['labelFilter'],
    cron: t['cron'],
    timeZone: t['timeZone'],
  };
}

/**
 * The allowlisted fields of `action` whose value differs between `from` and `to`, scalars and lists of strings only (a
 * cleared value or an empty list is null); null when nothing changed or the action has no allowlist. Both sides were recorded by the writer, never read
 * back from current state.
 */
export function changedFields(
  action: string,
  from: Record<string, unknown>,
  to: Record<string, unknown>,
): { from: FieldValues; to: FieldValues } | null {
  const allowed = AUDIT_CHANGE_ALLOWLIST[action];
  if (allowed === undefined) return null;
  const [was, now] = action === 'PATCH rules.update' ? [flatTrigger(from), flatTrigger(to)] : [from, to];
  const out = { from: {} as FieldValues, to: {} as FieldValues };
  for (const field of allowed) {
    const before = scalar(was[field]);
    const after = scalar(now[field]);
    if (before === undefined || after === undefined || before === after) continue;
    out.from[field] = before;
    out.to[field] = after;
  }
  return Object.keys(out.to).length === 0 ? null : out;
}

/** A service hands over the values before and after its update; the audit interceptor writes the allowlisted part. */
export function recordAuditChange(from: Record<string, unknown>, to: Record<string, unknown>): void {
  requestContext.set({ auditChange: { from, to } });
}

/** The recorded change of this request, removed so it is written once. */
export function takeAuditChange(): { from: Record<string, unknown>; to: Record<string, unknown> } | undefined {
  const change = requestContext.get()?.auditChange;
  requestContext.set({ auditChange: undefined });
  return change;
}

/** A runner route hands over the runner it acted on, so the audit row names it; ids and names only. */
export function recordAuditRunner(runner: { id: string; name: string }): void {
  requestContext.set({ auditRunner: runner });
}

/** The runner recorded for this request, removed so it is written once. */
export function takeAuditRunner(): { id: string; name: string } | undefined {
  const runner = requestContext.get()?.auditRunner;
  requestContext.set({ auditRunner: undefined });
  return runner;
}

/** The audit entry of a runner size change: numbers and names only. */
export function runnerSizeAuditEntry(input: {
  projectId: string;
  runner: { id: string; name: string };
  before: RunnerSize | null;
  after: RunnerSize | null;
}): {
  action: 'project.runner_size.updated';
  targetType: 'runners';
  targetId: string;
  payload: {
    projectId: string;
    runnerId: string;
    runnerName: string;
    before: RunnerSize | null;
    after: RunnerSize | null;
  };
} {
  return {
    action: 'project.runner_size.updated',
    targetType: 'runners',
    targetId: input.runner.id,
    payload: {
      projectId: input.projectId,
      runnerId: input.runner.id,
      runnerName: input.runner.name,
      before: input.before,
      after: input.after,
    },
  };
}

interface NetworkAccessInput {
  level: string;
  allowedRules: readonly string[];
  allowPackageManagers: boolean;
}

/** The setting under its audit field names; the rules are one text, null when there are none. */
function networkFields({ level, allowedRules, allowPackageManagers }: NetworkAccessInput): {
  networkLevel: string;
  allowedRules: string | null;
  allowPackageManagers: boolean;
} {
  return { networkLevel: level, allowedRules: allowedRules.join(', ') || null, allowPackageManagers };
}

/** The audit entry of a change to one network profile of a runner. */
export function runnerNetworkAuditEntry(input: {
  projectId: string;
  runner: { id: string; name: string };
  profile: NetworkProfile;
  before: NetworkAccessInput;
  after: NetworkAccessInput;
}): {
  action: 'project.runner_network.updated';
  targetType: 'runners';
  targetId: string;
  payload: {
    projectId: string;
    runnerId: string;
    runnerName: string;
    networkProfile: NetworkProfile;
    before: ReturnType<typeof networkFields>;
    after: ReturnType<typeof networkFields>;
  };
} {
  return {
    action: 'project.runner_network.updated',
    targetType: 'runners',
    targetId: input.runner.id,
    payload: {
      projectId: input.projectId,
      runnerId: input.runner.id,
      runnerName: input.runner.name,
      networkProfile: input.profile,
      before: networkFields(input.before),
      after: networkFields(input.after),
    },
  };
}
