import { describe, expect, it } from 'vitest';
import {
  AuditAction,
  PlatformAuditAction,
  type AuditChange,
  type AuditEntryDto,
  type PlatformAuditEntryDto,
} from '@agentdesk/contracts';
import { toPlatformAuditRow } from '@/features/platform/map';
import { toAuditRow } from './map';

const NOW = new Date('2026-12-04T12:00:00.000Z');
const ID = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';

const change = (field: string, from: string | null, to: string | null): AuditChange => ({ field, from, to });

function dto(action: string, changes: AuditChange[]): AuditEntryDto {
  return {
    id: ID,
    at: '2026-12-04T11:00:00.000Z',
    actor: { userId: 'u1', name: 'Alice Doe', handle: 'alice' },
    actorKind: null,
    action,
    target: { type: 'org', id: 'o1', label: 'Harbor' },
    changes,
    projects: [],
  };
}

function platformDto(action: PlatformAuditEntryDto['action'], changes: AuditChange[]): PlatformAuditEntryDto {
  return {
    id: ID,
    at: '2026-12-04T11:00:00.000Z',
    actor: { userId: 'u1', name: 'Pat Platform', handle: 'pat' },
    action,
    target: { type: 'org', id: ORG, label: 'Harbor' },
    org: { id: ORG, name: 'Harbor' },
    changes,
    reason: null,
  } as PlatformAuditEntryDto;
}

// Value changes carry an old value; grants, invitations and removals never get a table.
const VALUE_CHANGE = new Set([
  'member.role_changed',
  'project_member.role_changed',
  'org.updated',
  'org.suspended',
  'org.reactivated',
  'resource_allocation.updated',
  'project.runner_size.updated',
]);

describe('org and project feed: the detail table for every audit action', () => {
  it.each(AuditAction.options)('%s', (action) => {
    const row = toAuditRow(dto(action, [change('status', 'Old', 'New')]), NOW);
    if (VALUE_CHANGE.has(action)) expect(row.changes).toEqual([{ label: 'Status', from: 'Old', to: 'New' }]);
    else expect(row.changes ?? []).toEqual([]);
    expect(toAuditRow(dto(action, []), NOW).changes ?? []).toEqual([]);
  });

  it.each([
    ['PATCH projects.update', 'Run time limit (seconds)'],
    ['PATCH rules.update', 'Enabled'],
    ['PATCH agents.update', 'Max turns'],
  ])('%s shows its recorded fields, and none for a legacy row', (action, label) => {
    const field = { 'Run time limit (seconds)': 'timeoutSeconds', Enabled: 'enabled', 'Max turns': 'maxTurns' }[label];
    const row = toAuditRow(dto(action, [change(field ?? '', '60', '120')]), NOW);
    expect(row.changes).toEqual([{ label, from: '60', to: '120' }]);
    expect(toAuditRow(dto(action, []), NOW).changes ?? []).toEqual([]);
  });

  it('shows a lifecycle request with no table', () => {
    expect(toAuditRow(dto('POST runs.resume', []), NOW).changes ?? []).toEqual([]);
  });
});

describe('platform feed: the detail table for every platform audit action', () => {
  it.each(PlatformAuditAction.options)('%s', (action) => {
    const row = toPlatformAuditRow(platformDto(action, [change('status', 'Old', 'New')]), NOW);
    if (VALUE_CHANGE.has(action)) expect(row.changes).toEqual([{ label: 'Status', from: 'Old', to: 'New' }]);
    else expect(row.changes ?? []).toEqual([]);
  });
});
