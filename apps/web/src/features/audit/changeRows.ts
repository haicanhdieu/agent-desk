import type { AuditChange } from '@agentdesk/contracts';
import { connectionCopy } from '@/mocks/connection';
import type { AuditChangeRow } from '@/mocks/types';

const LABELS: Record<string, string> = {
  role: 'Role',
  name: 'Name',
  slug: 'URL slug',
  status: 'Status',
  triggerMode: 'Trigger mode',
  pollIntervalSeconds: 'Poll interval (seconds)',
  maxRunsPerTicket: 'Runs per ticket',
  timeoutSeconds: 'Run time limit (seconds)',
  pausedKeepSeconds: 'Keep paused runs for (seconds)',
  doneKeepSeconds: 'Keep succeeded sessions for (seconds)',
  idleEndSeconds: 'Pause after no activity (seconds)',
  keptDoneSessionsMax: 'Sessions to keep at most',
  autoRequeue: 'Auto requeue',
  autoResumeMax: 'Automatic resumes',
  command: 'Command',
  labelFilter: 'Label filter',
  target: 'Target',
  triggerType: 'When',
  cron: 'Cron',
  timeZone: 'Time zone',
  enabled: 'Enabled',
  kind: 'Kind',
  skillName: 'Skill',
  model: 'Model',
  effort: 'Effort',
  accountLabel: 'Account label',
  maxTurns: 'Max turns',
  cpuMillicores: 'CPU (millicores)',
  memoryMiB: 'Memory (MiB)',
  cpuGuaranteed: 'CPU guaranteed (millicores)',
  cpuMaximum: 'CPU maximum (millicores)',
  memoryGuaranteed: 'Memory guaranteed (MiB)',
  memoryMaximum: 'Memory maximum (MiB)',
  networkLevel: 'Network access',
  allowedRules: 'Allowed sites',
  allowPackageManagers: 'Allow package managers',
};

const CODE_LABELS: Record<string, string> = {
  codeTriggerMode: 'Repository trigger mode',
  codePollIntervalSeconds: 'Repository check interval',
};

const TRIGGER_MODES = { webhook: 'Webhook', polling: 'Polling', none: connectionCopy.noTrigger };

/** Fields whose recorded value is a code, shown as the words of the screen that sets them. */
const VALUE_LABELS: Record<string, Record<string, string>> = {
  networkLevel: { none: 'None', limited: 'Limited', full: 'Full' },
  allowPackageManagers: { false: 'Off', true: 'On' },
  triggerMode: TRIGGER_MODES,
  codeTriggerMode: TRIGGER_MODES,
};

const shown = (field: string, value: string | null): string | null =>
  value === null ? null : (VALUE_LABELS[field]?.[value] ?? value);

const BOARD_LABELS: Record<string, string> = {
  triggerMode: 'Board trigger mode',
  pollIntervalSeconds: 'Board check interval',
};

/**
 * Only these events change a value, so only they get an old/new table: grants, invitations, creations, removals and
 * lifecycle events (resume, finish, platform admin changes) never do, whatever the API sent.
 */
const VALUE_CHANGE_ACTIONS = new Set([
  'member.role_changed',
  'project_member.role_changed',
  'org.updated',
  'org.suspended',
  'org.reactivated',
  'resource_allocation.updated',
  'project.runner_size.updated',
  'project.runner_network.updated',
]);
const isValueChange = (action: string): boolean => VALUE_CHANGE_ACTIONS.has(action) || /^(PATCH|PUT) /.test(action);

/** `someNewSetting` -> `Some new setting`: a readable label for a field the app has no name for yet. */
function spelled(field: string): string {
  const words = field
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_.-]+/g, ' ')
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The Field / Old value / New value rows of an event, from the changes the API recorded. Empty (no detail view) for
 * an event without recorded changes and for grants, invitations and removals: nothing is guessed or derived.
 */
export function changeRowsOf(action: string, changes: AuditChange[]): AuditChangeRow[] {
  if (!isValueChange(action)) return [];
  // An entry that names a code field is per side: the board's own fields are then labelled as the board's.
  const perSide = changes.some((c) => c.field in CODE_LABELS);
  return changes.map((c) => ({
    label:
      (perSide ? (CODE_LABELS[c.field] ?? BOARD_LABELS[c.field]) : undefined) ?? LABELS[c.field] ?? spelled(c.field),
    from: shown(c.field, c.from),
    to: shown(c.field, c.to),
  }));
}
