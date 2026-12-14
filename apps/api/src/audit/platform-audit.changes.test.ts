import { describe, expect, it } from 'vitest';
import { PlatformAuditAction } from '@agentdesk/contracts';
import { changesOf, toEntry } from './platform-audit.service';

const limits = (cpuMax: number) => ({
  cpu: { guaranteed: 1, maximum: cpuMax },
  memory: { guaranteed: 4, maximum: 8 },
});

describe('platform audit changesOf resource_allocation.updated', () => {
  it('shows each changed limit with its old and new value', () => {
    expect(
      changesOf('resource_allocation.updated', {
        change: 'resource_allocation',
        before: limits(2),
        after: limits(3),
        version: 4,
      }),
    ).toEqual([{ field: 'cpuMaximum', from: '2', to: '3' }]);
  });

  it('shows none when there was no earlier saved value (an old value is never guessed)', () => {
    expect(changesOf('resource_allocation.updated', { before: null, after: limits(3) })).toEqual([]);
  });
});

describe('platform audit login_method rows (BR-24)', () => {
  const row = (action: string, payload: Record<string, unknown>) => ({
    id: '11111111-1111-4111-8111-111111111111',
    actorUserId: 'u1',
    action,
    targetType: 'login_method',
    targetId: '22222222-2222-4222-8222-222222222222',
    targetOrgId: null,
    payload,
    createdAt: new Date('2026-12-14T10:00:00.000Z'),
  });

  it.each(PlatformAuditAction.options.filter((a) => a.startsWith('login_method.')))(
    'labels a %s entry with the method slug and shows no secret value',
    (action) => {
      const entry = toEntry(
        row(action, { slug: 'e2e-audit', pluginId: 'oidc', keys: ['name', 'secrets.clientSecret'] }),
        action,
        'Dev Admin',
        'dev-admin',
        null,
        new Map(),
      );
      expect(entry.target).toEqual({
        type: 'login_method',
        id: '22222222-2222-4222-8222-222222222222',
        label: 'e2e-audit',
      });
      expect(entry.changes).toEqual([]);
      expect(JSON.stringify(entry)).not.toContain('audit-secret-not-real');
    },
  );

  it('has no label when the payload carries no slug', () => {
    const entry = toEntry(row('login_method.deleted', {}), 'login_method.deleted', null, null, null, new Map());
    expect(entry.target.label).toBeNull();
  });
});
