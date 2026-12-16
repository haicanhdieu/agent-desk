import { describe, expect, it } from 'vitest';
import { OrgStatus } from '../enums';
import { ORG_STATUS_REASON_MAX } from '../org-context';
import { pageOf } from './page';
import {
  CreateOrgRequest,
  GrantPlatformAdminRequest,
  OrgDto,
  OrgStatusChangeRequest,
  PlatformAuditAction,
  PlatformAuditEntryDto,
  PlatformAuditListQuery,
  PlatformAdminDto,
  ORG_SEARCH_MAX,
  PlatformMemberDto,
  PlatformOrgDetailDto,
  PlatformOrgDto,
  PlatformOrgListQuery,
  PlatformRoleDto,
  PlatformSessionDto,
  UpdateOrgRequest,
} from './platform';

const ID = '33333333-3333-4333-8333-333333333333';

describe('CreateOrgRequest', () => {
  const ok = { name: 'Acme', slug: 'acme' };
  it('accepts a 100-char name', () => {
    expect(CreateOrgRequest.safeParse({ ...ok, name: 'n'.repeat(100) }).success).toBe(true);
  });
  it.each([
    ['missing name', { slug: 'acme' }, 'name'],
    ['missing slug', { name: 'Acme' }, 'slug'],
    ['101-char name', { ...ok, name: 'n'.repeat(101) }, 'name'],
    ['bad slug', { ...ok, slug: '-x' }, 'slug'],
  ])('rejects %s at the field', (_n, body, field) => {
    const r = CreateOrgRequest.safeParse(body);
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.path).toEqual([field]);
  });
});

describe('PlatformMemberDto', () => {
  it('requires email', () => {
    expect(PlatformMemberDto.safeParse({ userId: 'u', handle: null, name: 'N', assignments: [] }).success).toBe(false);
    expect(
      PlatformMemberDto.safeParse({ userId: 'u', handle: null, name: 'N', email: 'a@b.co', assignments: [] }).success,
    ).toBe(true);
  });
});

describe('PlatformRoleDto', () => {
  it('parses a RoleDto fixture', () => {
    expect(
      PlatformRoleDto.safeParse({
        id: ID,
        key: 'admin',
        name: 'Admin',
        builtIn: true,
        assignableScopes: ['org'],
        permissions: [{ permission: 'project:read', condition: 'any' }],
      }).success,
    ).toBe(true);
  });
});

describe('GrantPlatformAdminRequest', () => {
  const tail = `${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(57)}.com`;
  const long254 = `${'a'.repeat(64)}@${tail}`;
  it('accepts a 254-character email', () => {
    expect(long254).toHaveLength(254);
    expect(GrantPlatformAdminRequest.safeParse({ email: long254 }).success).toBe(true);
  });
  it.each([
    ['empty body', {}],
    ['not an email', { email: 'not-an-email' }],
    ['255-character email', { email: `a${long254}` }],
  ])('rejects %s at the email field', (_n, body) => {
    const r = GrantPlatformAdminRequest.safeParse(body);
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.path).toEqual(['email']);
  });
  it('rejects an unknown key', () => {
    expect(GrantPlatformAdminRequest.safeParse({ email: 'a@b.co', extra: 1 }).success).toBe(false);
  });
  it('trims and lowercases', () => {
    expect(GrantPlatformAdminRequest.parse({ email: '  E2E-AB@DEV.LOCAL  ' }).email).toBe('e2e-ab@dev.local');
  });
});

describe('PlatformAdminDto', () => {
  const base = { id: ID, email: 'a@dev.local', grantedAt: '2026-01-01T00:00:00.000Z' };
  const entries = [
    { ...base, userId: 'u1', name: 'Admin', handle: 'admin', grantedBy: null, lastWorkingAdmin: true },
    {
      ...base,
      userId: 'u2',
      name: 'Bo',
      handle: 'bo',
      grantedBy: { name: 'Admin', handle: 'admin' },
      lastWorkingAdmin: false,
    },
    { ...base, userId: null, name: null, handle: null, grantedBy: null, lastWorkingAdmin: false },
  ];
  it('parses an entry with no account and no granter', () => {
    expect(PlatformAdminDto.safeParse(entries[2]).success).toBe(true);
  });
  it('parses a page of entries', () => {
    expect(pageOf(PlatformAdminDto).safeParse({ items: entries, page: 1, pageSize: 20, total: 3 }).success).toBe(true);
  });
  it('requires lastWorkingAdmin to be a boolean', () => {
    const { lastWorkingAdmin: _flag, ...without } = entries[0] ?? {};
    expect(PlatformAdminDto.safeParse(without).success).toBe(false);
    expect(PlatformAdminDto.safeParse({ ...entries[0], lastWorkingAdmin: 'yes' }).success).toBe(false);
  });
  it('rejects a granter without a handle', () => {
    expect(PlatformAdminDto.safeParse({ ...entries[1], grantedBy: { name: 'x' } }).success).toBe(false);
  });
});

describe('UpdateOrgRequest', () => {
  it.each([
    ['empty body', {}],
    ['empty name', { name: '' }],
    ['101-char name', { name: 'a'.repeat(101) }],
    ['uppercase slug', { slug: 'Acme' }],
    ['leading dash slug', { slug: '-acme' }],
    ['trailing dash slug', { slug: 'acme-' }],
    ['underscore slug', { slug: 'ac_me' }],
    ['empty slug', { slug: '' }],
    ['64-char slug', { slug: 'a'.repeat(64) }],
  ])('rejects %s', (_n, body) => {
    expect(UpdateOrgRequest.safeParse(body).success).toBe(false);
  });
  it.each([
    ['1-char name', { name: 'a' }],
    ['100-char name', { name: 'a'.repeat(100) }],
    ['63-char slug', { slug: 'a'.repeat(63) }],
    ['name and slug', { name: 'Acme', slug: 'acme' }],
  ])('accepts %s', (_n, body) => {
    expect(UpdateOrgRequest.safeParse(body).success).toBe(true);
  });
});

describe('OrgDto', () => {
  it('parses id, name and slug', () => {
    expect(OrgDto.safeParse({ id: ID, name: 'Acme', slug: 'acme' }).success).toBe(true);
  });
});

describe('PlatformSessionDto', () => {
  it('parses { platformAdmin: boolean }', () => {
    expect(PlatformSessionDto.safeParse({ platformAdmin: false }).success).toBe(true);
  });
  it('rejects an empty object and a non-boolean', () => {
    expect(PlatformSessionDto.safeParse({}).success).toBe(false);
    expect(PlatformSessionDto.safeParse({ platformAdmin: 'true' }).success).toBe(false);
  });
});

describe('PlatformOrgDto directory fields', () => {
  const org = {
    id: ID,
    name: 'Acme',
    slug: 'acme',
    memberCount: 1,
    createdAt: '2026-11-01T10:00:00.000Z',
    status: 'active',
    suspendedAt: null,
    projectCount: 0,
    lastActivityAt: null,
    owner: null,
  };
  it('accepts a null owner and a null lastActivityAt', () => {
    expect(PlatformOrgDto.safeParse(org).success).toBe(true);
  });
  it('accepts an owner', () => {
    const owner = { userId: 'u', name: 'N', handle: null, email: 'a@b.co' };
    expect(PlatformOrgDto.safeParse({ ...org, owner }).success).toBe(true);
  });
  it.each(['status', 'suspendedAt', 'projectCount', 'lastActivityAt', 'owner'])('requires %s', (key) => {
    const rest: Record<string, unknown> = { ...org };
    delete rest[key];
    expect(PlatformOrgDto.safeParse(rest).success).toBe(false);
  });
  it('rejects a status that is not active or suspended', () => {
    expect(OrgStatus.safeParse('deleted').success).toBe(false);
  });
  it('the detail adds a nullable suspension', () => {
    expect(PlatformOrgDetailDto.safeParse({ ...org, suspension: null }).success).toBe(true);
    const suspension = {
      at: '2026-11-02T10:00:00.000Z',
      reason: 'abuse',
      by: { userId: 'u', name: 'N', handle: null },
    };
    expect(PlatformOrgDetailDto.safeParse({ ...org, suspension }).success).toBe(true);
    expect(PlatformOrgDetailDto.safeParse({ ...org, suspension: { ...suspension, by: null } }).success).toBe(true);
    expect(PlatformOrgDetailDto.safeParse(org).success).toBe(false);
  });
});

describe('PlatformOrgListQuery', () => {
  it('caps the search at ORG_SEARCH_MAX', () => {
    expect(ORG_SEARCH_MAX).toBe(100);
  });
  it.each([{}, { q: 'a'.repeat(100) }, { status: 'suspended' }])('accepts %j', (q) => {
    expect(PlatformOrgListQuery.safeParse(q).success).toBe(true);
  });
  it.each([{ q: 'a'.repeat(101) }, { status: 'deleted' }])('rejects %j', (q) => {
    expect(PlatformOrgListQuery.safeParse(q).success).toBe(false);
  });
});

describe('OrgStatusChangeRequest (BR-33)', () => {
  it.each([[''], ['   '], ['x'.repeat(ORG_STATUS_REASON_MAX + 1)]])('rejects reason %j at /reason', (reason) => {
    const r = OrgStatusChangeRequest.safeParse({ reason });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.path).toEqual(['reason']);
  });
  it('accepts 1 and 500 characters, trimmed', () => {
    expect(OrgStatusChangeRequest.parse({ reason: ' x ' }).reason).toBe('x');
    expect(OrgStatusChangeRequest.safeParse({ reason: 'x'.repeat(ORG_STATUS_REASON_MAX) }).success).toBe(true);
  });
  it('rejects an extra key', () => {
    expect(OrgStatusChangeRequest.safeParse({ reason: 'x', note: 'y' }).success).toBe(false);
  });
});

describe('PlatformAuditAction (BR-53)', () => {
  it('has the twenty-one actions, including org.updated, resource_allocation.updated, the five login_method actions and the two plugin actions', () => {
    expect(PlatformAuditAction.options).toHaveLength(21);
    expect(PlatformAuditAction.options).toEqual(
      expect.arrayContaining([
        'system_prompt.updated',
        'system_prompt.restored',
        'org.suspended',
        'org.reactivated',
        'org.updated',
        'resource_allocation.updated',
        'platform_admin.granted',
        'login_method.created',
        'login_method.updated',
        'login_method.enabled',
        'login_method.disabled',
        'login_method.deleted',
        'plugin.enabled',
        'plugin.disabled',
      ]),
    );
  });
});

describe('PlatformAuditEntryDto (BR-45, BR-50)', () => {
  const entry = {
    id: ID,
    at: '2026-11-20T09:00:00.000Z',
    actor: { userId: 'u1', name: 'Dev Admin', handle: 'dev-admin' },
    action: 'org.updated',
    target: { type: 'org', id: ID, label: 'Acme' },
    org: { id: ID, name: 'Acme' },
    reason: null,
    changes: [{ field: 'name', from: 'Acme', to: 'Acme Inc' }],
  };
  it('accepts an entry and keeps exactly its keys', () => {
    expect(Object.keys(PlatformAuditEntryDto.parse(entry)).sort()).toEqual([
      'action',
      'actor',
      'at',
      'changes',
      'id',
      'org',
      'reason',
      'target',
    ]);
  });
  it('allows a gone actor, a gone org and a null handle or label', () => {
    expect(PlatformAuditEntryDto.safeParse({ ...entry, actor: null, org: null }).success).toBe(true);
    expect(
      PlatformAuditEntryDto.safeParse({
        ...entry,
        actor: { userId: 'u1', name: 'X', handle: null },
        target: { type: 'org', id: ID, label: null },
      }).success,
    ).toBe(true);
  });
  it('rejects an unknown action', () => {
    expect(PlatformAuditEntryDto.safeParse({ ...entry, action: 'org.deleted' }).success).toBe(false);
  });
});

describe('PlatformAuditListQuery (BR-45)', () => {
  it('accepts no filter, an orgId, and each action', () => {
    expect(PlatformAuditListQuery.safeParse({}).success).toBe(true);
    expect(PlatformAuditListQuery.safeParse({ orgId: ID }).success).toBe(true);
    for (const action of PlatformAuditAction.options) {
      expect(PlatformAuditListQuery.safeParse({ action }).success).toBe(true);
    }
  });
  it.each([{ orgId: 'not-a-uuid' }, { action: 'org.deleted' }])('rejects %j', (q) => {
    expect(PlatformAuditListQuery.safeParse(q).success).toBe(false);
  });
});
