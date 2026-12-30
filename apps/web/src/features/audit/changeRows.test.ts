import { describe, expect, it } from 'vitest';
import type { AuditChange, AuditChangeField } from '@agentdesk/contracts';
import { changeRowsOf } from './changeRows';

const change = (field: AuditChangeField, from: string | null, to: string | null): AuditChange => ({ field, from, to });

describe('changeRowsOf', () => {
  it.each([
    ['role', 'Role'],
    ['name', 'Name'],
    ['slug', 'URL slug'],
    ['status', 'Status'],
    ['triggerMode', 'Trigger mode'],
    ['pollIntervalSeconds', 'Poll interval (seconds)'],
    ['maxRunsPerTicket', 'Runs per ticket'],
    ['timeoutSeconds', 'Run time limit (seconds)'],
    ['pausedKeepSeconds', 'Keep paused runs for (seconds)'],
    ['doneKeepSeconds', 'Keep succeeded sessions for (seconds)'],
    ['idleEndSeconds', 'Pause after no activity (seconds)'],
    ['keptDoneSessionsMax', 'Sessions to keep at most'],
    ['autoRequeue', 'Auto requeue'],
    ['autoResumeMax', 'Automatic resumes'],
    ['command', 'Command'],
    ['labelFilter', 'Label filter'],
    ['target', 'Target'],
    ['triggerType', 'When'],
    ['cron', 'Cron'],
    ['timeZone', 'Time zone'],
    ['enabled', 'Enabled'],
    ['kind', 'Kind'],
    ['skillName', 'Skill'],
    ['model', 'Model'],
    ['effort', 'Effort'],
    ['accountLabel', 'Account label'],
    ['maxTurns', 'Max turns'],
    ['cpuMillicores', 'CPU (millicores)'],
    ['memoryMiB', 'Memory (MiB)'],
    ['cpuGuaranteed', 'CPU guaranteed (millicores)'],
    ['cpuMaximum', 'CPU maximum (millicores)'],
    ['memoryGuaranteed', 'Memory guaranteed (MiB)'],
    ['memoryMaximum', 'Memory maximum (MiB)'],
  ] as const)('names %s as "%s"', (field, label) => {
    expect(changeRowsOf('PATCH x.y', [change(field, 'a', 'b')])).toEqual([{ label, from: 'a', to: 'b' }]);
  });

  it('names the network access fields and values', () => {
    expect(
      changeRowsOf('project.runner_network.updated', [
        change('networkLevel', 'full', 'limited'),
        change('allowedRules', null, 'example.com, *.example.org'),
        change('allowPackageManagers', 'false', 'true'),
      ]),
    ).toEqual([
      { label: 'Network access', from: 'Full', to: 'Limited' },
      { label: 'Allowed sites', from: null, to: 'example.com, *.example.org' },
      { label: 'Allow package managers', from: 'Off', to: 'On' },
    ]);
  });

  it('names the None level, and keeps rule text that looks like a level or a flag', () => {
    expect(
      changeRowsOf('project.runner_network.updated', [
        change('networkLevel', 'limited', 'none'),
        change('allowedRules', 'full', 'true'),
      ]),
    ).toEqual([
      { label: 'Network access', from: 'Limited', to: 'None' },
      { label: 'Allowed sites', from: 'full', to: 'true' },
    ]);
  });

  it('spells out an unknown field readably, as plain text', () => {
    // The cast is the point: a newer API may send a field this build's allowlist does not know yet.
    const unknown = 'someNewSetting' as AuditChangeField;
    expect(changeRowsOf('PATCH x.y', [change(unknown, '1', '<b>2</b>')])).toEqual([
      { label: 'Some new setting', from: '1', to: '<b>2</b>' },
    ]);
  });

  it('keeps every changed field, in order, and an empty side as null', () => {
    expect(changeRowsOf('PATCH x.y', [change('name', 'A', 'B'), change('maxTurns', '5', null)])).toEqual([
      { label: 'Name', from: 'A', to: 'B' },
      { label: 'Max turns', from: '5', to: null },
    ]);
  });

  it.each(['assignment.granted', 'invitation.created', 'invitation.accepted'])(
    'shows no table for %s: a grant has no old value',
    (action) => {
      expect(changeRowsOf(action, [change('role', null, 'Admin')])).toEqual([]);
    },
  );

  it.each(['member.removed', 'project_member.removed', 'assignment.revoked'])(
    'shows no table for %s: a removal is not a value change',
    (action) => {
      expect(changeRowsOf(action, [change('role', 'Admin', null)])).toEqual([]);
    },
  );

  it('code-side fields get repository labels with old and new values', () => {
    expect(
      changeRowsOf('PATCH projects.update', [
        change('codeTriggerMode', 'polling', 'webhook'),
        change('codePollIntervalSeconds', '600', '300'),
        change('triggerMode', 'polling', 'webhook'),
        change('pollIntervalSeconds', '600', '120'),
      ]),
    ).toEqual([
      { label: 'Repository trigger mode', from: 'Polling', to: 'Webhook' },
      { label: 'Repository check interval', from: '600', to: '300' },
      { label: 'Board trigger mode', from: 'Polling', to: 'Webhook' },
      { label: 'Board check interval', from: '600', to: '120' },
    ]);
  });

  it('#772: both trigger mode fields read in words, not as stored values', () => {
    expect(
      changeRowsOf('PATCH projects.update', [
        change('codeTriggerMode', 'webhook', 'none'),
        change('triggerMode', 'none', 'polling'),
      ]),
    ).toEqual([
      { label: 'Repository trigger mode', from: 'Webhook', to: 'No automatic trigger' },
      { label: 'Board trigger mode', from: 'No automatic trigger', to: 'Polling' },
    ]);
  });

  it('without a code field, the board fields keep their plain labels', () => {
    expect(changeRowsOf('PATCH projects.update', [change('triggerMode', 'a', 'b')])).toEqual([
      { label: 'Trigger mode', from: 'a', to: 'b' },
    ]);
  });

  it('shows no table without changes', () => {
    expect(changeRowsOf('POST runs.resume', [])).toEqual([]);
  });

  it.each([
    'member.role_changed',
    'project_member.role_changed',
    'org.updated',
    'org.suspended',
    'org.reactivated',
    'resource_allocation.updated',
    'project.runner_size.updated',
  ])('shows the table for %s when an old value exists', (action) => {
    expect(changeRowsOf(action, [change('status', 'a', 'b')])).toHaveLength(1);
  });
});
