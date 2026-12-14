import { describe, expect, it } from 'vitest';
import { planAudit } from './login-methods.service';

const before = { name: 'Google', enabled: true, config: { clientId: 'old-id', hd: 'acme.com' } };

describe('planAudit', () => {
  it('names only the changed field keys, never a value', () => {
    const plan = planAudit(before, {
      name: 'Google Workspace',
      config: { clientId: 'new-id', hd: 'acme.com' },
      secrets: { clientSecret: 'top-secret-value' },
    });
    expect(plan).toEqual([
      { action: 'login_method.updated', keys: ['name', 'config.clientId', 'secrets.clientSecret'] },
    ]);
    expect(JSON.stringify(plan)).not.toContain('top-secret-value');
    expect(JSON.stringify(plan)).not.toContain('new-id');
  });

  it('a blank secret and an unchanged field change nothing', () => {
    expect(
      planAudit(before, { name: 'Google', secrets: { clientSecret: '' }, config: { clientId: 'old-id' } }),
    ).toEqual([]);
  });

  it('flipping enabled alone is one enabled or disabled entry', () => {
    expect(planAudit(before, { enabled: false })).toEqual([{ action: 'login_method.disabled', keys: ['enabled'] }]);
    expect(planAudit({ ...before, enabled: false }, { enabled: true })).toEqual([
      { action: 'login_method.enabled', keys: ['enabled'] },
    ]);
    expect(planAudit(before, { enabled: true })).toEqual([]);
  });

  it('a rename that also disables writes both entries', () => {
    expect(planAudit(before, { name: 'Other', enabled: false })).toEqual([
      { action: 'login_method.updated', keys: ['name'] },
      { action: 'login_method.disabled', keys: ['enabled'] },
    ]);
  });
});
