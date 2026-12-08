import { describe, expect, it } from 'vitest';
import { requestContext } from '../common/request-context';
import { AUDIT_CHANGE_ALLOWLIST, changedFields, recordAuditChange, takeAuditChange } from './audit-changes';

describe('changedFields', () => {
  it('keeps only allowlisted fields whose value changed, with the old and the new value', () => {
    const from = { name: 'Old', triggerMode: 'webhook', timeoutSeconds: 60, secretToken: 'sk-old' };
    const to = { name: 'New', triggerMode: 'webhook', timeoutSeconds: 120, secretToken: 'sk-new' };
    expect(changedFields('PATCH projects.update', from, to)).toEqual({
      from: { name: 'Old', timeoutSeconds: 60 },
      to: { name: 'New', timeoutSeconds: 120 },
    });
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
