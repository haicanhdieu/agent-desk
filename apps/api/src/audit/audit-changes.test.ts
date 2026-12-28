import { describe, expect, it } from 'vitest';
import { NetworkProfile } from '@agentdesk/contracts';
import { requestContext } from '../common/request-context';
import {
  AUDIT_CHANGE_ALLOWLIST,
  changedFields,
  recordAuditChange,
  recordAuditRunner,
  recordedChanges,
  runnerNetworkAuditEntry,
  runnerSizeAuditEntry,
  takeAuditChange,
  takeAuditRunner,
} from './audit-changes';

describe('changedFields', () => {
  it('keeps only allowlisted fields whose value changed, with the old and the new value', () => {
    const from = { name: 'Old', triggerMode: 'webhook', timeoutSeconds: 60, secretToken: 'sk-old' };
    const to = { name: 'New', triggerMode: 'webhook', timeoutSeconds: 120, secretToken: 'sk-new' };
    expect(changedFields('PATCH projects.update', from, to)).toEqual({
      from: { name: 'Old', timeoutSeconds: 60 },
      to: { name: 'New', timeoutSeconds: 120 },
    });
  });

  it('a spawner change records name, trigger type and the flattened trigger fields, never prompt text', () => {
    const base = { enabled: true, kind: 'prompt', skillName: null, model: null, effort: null, prompt: 'ticket text' };
    const from = {
      ...base,
      name: 'Nightly',
      trigger: { type: 'command', command: 'fix', target: 'any', labelFilter: ['bug'] },
    };
    const to = {
      ...base,
      name: 'Weekly',
      prompt: 'other ticket text',
      trigger: { type: 'schedule', cron: '0 9 * * 1', timeZone: 'Asia/Saigon' },
    };
    const changed = changedFields('PATCH rules.update', from, to);
    expect(changed).toEqual({
      from: {
        name: 'Nightly',
        triggerType: 'command',
        command: 'fix',
        labelFilter: 'bug',
        target: 'any',
        cron: null,
        timeZone: null,
      },
      to: {
        name: 'Weekly',
        triggerType: 'schedule',
        command: null,
        labelFilter: null,
        target: null,
        cron: '0 9 * * 1',
        timeZone: 'Asia/Saigon',
      },
    });
    expect(JSON.stringify(changed)).not.toContain('ticket text');
  });

  it('a schedule edit records the cron and the zone old and new, and nothing for an unchanged trigger', () => {
    const at = (cron: string, timeZone: string) => ({
      name: 'S',
      trigger: { type: 'schedule', cron, timeZone },
    });
    expect(changedFields('PATCH rules.update', at('0 9 * * 1', 'UTC'), at('30 9 * * 1', 'Asia/Saigon'))).toEqual({
      from: { cron: '0 9 * * 1', timeZone: 'UTC' },
      to: { cron: '30 9 * * 1', timeZone: 'Asia/Saigon' },
    });
    expect(changedFields('PATCH rules.update', at('0 9 * * 1', 'UTC'), at('0 9 * * 1', 'UTC'))).toBeNull();
  });

  it('code-side fields are diffed', () => {
    const from = { triggerMode: 'polling', codeTriggerMode: 'polling', codePollIntervalSeconds: 600 };
    const to = { triggerMode: 'polling', codeTriggerMode: 'webhook', codePollIntervalSeconds: 1800 };
    expect(changedFields('PATCH projects.update', from, to)).toEqual({
      from: { codeTriggerMode: 'polling', codePollIntervalSeconds: 600 },
      to: { codeTriggerMode: 'webhook', codePollIntervalSeconds: 1800 },
    });
  });

  it('never carries a field outside the allowlist, even when it changed', () => {
    const out = changedFields('PATCH rules.update', { prompt: 'a', agentId: 'x' }, { prompt: 'b', agentId: 'y' });
    expect(out).toBeNull();
  });

  it('is null for an action with no allowlist and for an unchanged update', () => {
    expect(changedFields('POST runs.resume', { name: 'a' }, { name: 'b' })).toBeNull();
    expect(changedFields('PATCH projects.update', { name: 'a' }, { name: 'a' })).toBeNull();
  });

  it('records a cleared value as null and ignores non-scalar values', () => {
    expect(
      changedFields('PATCH agents.update', { maxTurns: 5, name: { x: 1 } }, { maxTurns: null, name: { x: 2 } }),
    ).toEqual({
      from: { maxTurns: 5 },
      to: { maxTurns: null },
    });
  });

  it('records a list of strings as its sorted, comma-joined text and an empty list as cleared', () => {
    expect(changedFields('PATCH rules.update', { labelFilter: ['b', 'a'] }, { labelFilter: ['c', 'a'] })).toEqual({
      from: { labelFilter: 'a, b' },
      to: { labelFilter: 'a, c' },
    });
    expect(changedFields('PATCH rules.update', { labelFilter: ['a'] }, { labelFilter: [] })).toEqual({
      from: { labelFilter: 'a' },
      to: { labelFilter: null },
    });
    // the same labels in another order are no change
    expect(changedFields('PATCH rules.update', { labelFilter: ['a', 'b'] }, { labelFilter: ['b', 'a'] })).toBeNull();
    // a list holding anything but strings is dropped like any other non-scalar value
    expect(changedFields('PATCH rules.update', { labelFilter: [1] }, { labelFilter: [2] })).toBeNull();
  });

  it('allowlists no secret-shaped field for any action', () => {
    const all = Object.values(AUDIT_CHANGE_ALLOWLIST).flat();
    expect(all.filter((f) => /secret|token|password|credential|key|prompt|value/i.test(f))).toEqual([]);
  });
});

describe('recordAuditChange', () => {
  it('stores the before and after on the request context for the interceptor, once taken it is gone', () => {
    requestContext.run({ requestId: 'r1' }, () => {
      recordAuditChange({ name: 'a' }, { name: 'b' });
      expect(takeAuditChange()).toEqual({ from: { name: 'a' }, to: { name: 'b' } });
      expect(takeAuditChange()).toBeUndefined();
    });
  });

  it('does nothing outside a request', () => {
    expect(() => recordAuditChange({}, {})).not.toThrow();
    expect(takeAuditChange()).toBeUndefined();
  });
});

describe('recordAuditRunner', () => {
  it('hands the runner to the interceptor once', () => {
    requestContext.run({ requestId: 'r1' }, () => {
      recordAuditRunner({ id: 'run-1', name: 'Large' });
      expect(takeAuditRunner()).toEqual({ id: 'run-1', name: 'Large' });
      expect(takeAuditRunner()).toBeUndefined();
    });
  });

  it('does nothing outside a request', () => {
    expect(() => recordAuditRunner({ id: 'a', name: 'b' })).not.toThrow();
    expect(takeAuditRunner()).toBeUndefined();
  });
});

describe('runnerSizeAuditEntry', () => {
  it('targets the runner and carries numbers and names only', () => {
    const before = { cpuMillicores: 500, memoryMiB: 512 };
    const entry = runnerSizeAuditEntry({
      projectId: 'p1',
      runner: { id: 'r1', name: 'Large' },
      before,
      after: null,
    });
    expect(entry).toEqual({
      action: 'project.runner_size.updated',
      targetType: 'runners',
      targetId: 'r1',
      payload: { projectId: 'p1', runnerId: 'r1', runnerName: 'Large', before, after: null },
    });
  });
});

describe('runnerNetworkAuditEntry', () => {
  const runner = { id: 'r1', name: 'Large' };
  const before = { level: 'full', allowedRules: [], allowPackageManagers: false };
  const after = { level: 'limited', allowedRules: ['example.com', '*.example.org'], allowPackageManagers: true };

  it('targets the runner and carries the old and new network setting, rules as one text', () => {
    expect(runnerNetworkAuditEntry({ projectId: 'p1', runner, profile: 'agent', before, after })).toEqual({
      action: 'project.runner_network.updated',
      targetType: 'runners',
      targetId: 'r1',
      payload: {
        projectId: 'p1',
        runnerId: 'r1',
        runnerName: 'Large',
        networkProfile: 'agent',
        before: { networkLevel: 'full', allowedRules: null, allowPackageManagers: false },
        after: { networkLevel: 'limited', allowedRules: 'example.com, *.example.org', allowPackageManagers: true },
      },
    });
  });

  it('records the network changes of the entry as text, unchanged fields left out', () => {
    const changesTo = (next: typeof after) => {
      const entry = runnerNetworkAuditEntry({ projectId: 'p1', runner, profile: 'agent', before, after: next });
      return recordedChanges(entry.action, entry.payload);
    };
    expect(changesTo(after)).toEqual([
      { field: 'networkLevel', from: 'full', to: 'limited' },
      { field: 'allowedRules', from: null, to: 'example.com, *.example.org' },
      { field: 'allowPackageManagers', from: 'false', to: 'true' },
    ]);
    expect(changesTo({ ...before, level: 'none' })).toEqual([{ field: 'networkLevel', from: 'full', to: 'none' }]);
  });

  it('the entry names the profile', () => {
    for (const profile of NetworkProfile.options) {
      const entry = runnerNetworkAuditEntry({ projectId: 'p1', runner, profile, before, after });
      expect(entry.payload.networkProfile).toBe(profile);
      expect(recordedChanges(entry.action, entry.payload).map((c) => c.field)).toEqual([
        'networkLevel',
        'allowedRules',
        'allowPackageManagers',
      ]);
    }
  });
});
