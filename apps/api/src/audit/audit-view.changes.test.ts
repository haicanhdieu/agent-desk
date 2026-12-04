import { describe, expect, it } from 'vitest';
import { auditViewerOf, toAuditEntry, type AuditLookups, type AuditRowIn } from './audit-view';

const lookups: AuditLookups = {
  projectNames: new Map(),
  users: new Map([['u-actor', { name: 'Alice Doe', handle: 'alice' }]]),
  invitationEmails: new Map(),
  roleNames: new Map(),
  targetLabels: new Map(),
};
const viewer = auditViewerOf({ userId: 'o', grants: [] });

function changesOf(action: string, payload: Record<string, unknown>) {
  const row: AuditRowIn = {
    id: '11111111-1111-4111-8111-111111111111',
    at: new Date('2026-12-01T10:00:00.000Z'),
    actorUserId: 'u-actor',
    action,
    targetType: null,
    targetId: null,
    payload,
    projectIds: [],
  };
  return toAuditEntry(row, lookups, viewer).changes;
}

describe('toAuditEntry changes from recorded old and new values', () => {
  it.each([
    [
      'PATCH projects.update',
      { changeRecorded: true, from: { name: 'A', timeoutSeconds: 60 }, to: { name: 'B', timeoutSeconds: 120 } },
      [
        { field: 'name', from: 'A', to: 'B' },
        { field: 'timeoutSeconds', from: '60', to: '120' },
      ],
    ],
    [
      'PATCH rules.update',
      { changeRecorded: true, from: { enabled: true }, to: { enabled: false } },
      [{ field: 'enabled', from: 'true', to: 'false' }],
    ],
    [
      'PATCH agents.update',
      { changeRecorded: true, from: { maxTurns: 5 }, to: { maxTurns: null } },
      [{ field: 'maxTurns', from: '5', to: null }],
    ],
    [
      'project.runner_size.updated',
      {
        projectId: 'p',
        before: { cpuMillicores: 500, memoryMiB: 512 },
        after: { cpuMillicores: 1000, memoryMiB: 512 },
      },
      [{ field: 'cpuMillicores', from: '500', to: '1000' }],
    ],
    [
      'resource_allocation.updated',
      {
        before: { cpu: { guaranteed: 1, maximum: 2 }, memory: { guaranteed: 4, maximum: 8 } },
        after: { cpu: { guaranteed: 1, maximum: 3 }, memory: { guaranteed: 4, maximum: 8 } },
      },
      [{ field: 'cpuMaximum', from: '2', to: '3' }],
    ],
    [
      'resource_allocation.updated, first limits (no old value)',
      { before: null, after: { cpu: { guaranteed: 1, maximum: 2 }, memory: { guaranteed: 4, maximum: 8 } } },
      [],
    ],
  ])('%s', (action, payload, expected) => {
    expect(changesOf(action.replace(/,.*/, ''), payload)).toEqual(expected);
  });

  it('shows no change for a legacy row without from/to, and for an action with no allowlist', () => {
    expect(changesOf('PATCH projects.update', { name: 'B' })).toEqual([]);
    expect(changesOf('POST runs.resume', { changeRecorded: true, from: { name: 'a' }, to: { name: 'b' } })).toEqual([]);
  });

  it('shows no change for a legacy request row whose stored body forged from/to (no marker)', () => {
    const forged = { from: { name: 'Fake old' }, to: { name: 'Fake new' } };
    expect(changesOf('PATCH projects.update', forged)).toEqual([]);
    expect(changesOf('PATCH projects.update', { ...forged, changeRecorded: 'yes' })).toEqual([]);
  });

  it('shows the change of a row the writer marked as recorded', () => {
    const payload = { changeRecorded: true, from: { name: 'Old' }, to: { name: 'New' } };
    expect(changesOf('PATCH projects.update', payload)).toEqual([{ field: 'name', from: 'Old', to: 'New' }]);
  });

  it('never shows a field outside the allowlist or a non-scalar value', () => {
    expect(
      changesOf('PATCH rules.update', {
        changeRecorded: true,
        from: { prompt: 'old text', enabled: { x: 1 } },
        to: { prompt: 'new text', enabled: { x: 2 } },
      }),
    ).toEqual([]);
  });
});
