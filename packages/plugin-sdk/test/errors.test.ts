import { describe, expect, it } from 'vitest';
import { PluginError, isPluginError } from '../src/index';

describe('PluginError', () => {
  it('keeps code, reason and never a message from the caller', () => {
    const e = new PluginError('conflict', {
      reason: 'skill_branch_exists',
      retryAfter: '30',
      upstreamStatus: 409,
      // Untyped on purpose: a caller must not be able to smuggle provider text in.
      ...({ message: 'secret provider text' } as object),
    });
    expect(e.code).toBe('conflict');
    expect(e.reason).toBe('skill_branch_exists');
    expect(e.retryAfter).toBe('30');
    expect(e.upstreamStatus).toBe(409);
    expect(e.message).toBe('conflict');
    expect(e.message).not.toContain('secret');
    expect(e).toBeInstanceOf(Error);
  });

  it('keeps the webhook_unreachable reason', () => {
    const e = new PluginError('conflict', { reason: 'webhook_unreachable' });
    expect(e.reason).toBe('webhook_unreachable');
  });

  it('keeps the field of a setup_field_invalid conflict', () => {
    const e = new PluginError('conflict', { reason: 'setup_field_invalid', field: 'appId' });
    expect(e.reason).toBe('setup_field_invalid');
    expect(e.field).toBe('appId');
  });

  it('isPluginError recognises only PluginError instances', () => {
    expect(isPluginError(new PluginError('reauth'))).toBe(true);
    expect(isPluginError(new Error('reauth'))).toBe(false);
    expect(isPluginError({ code: 'reauth' })).toBe(false);
    expect(isPluginError(null)).toBe(false);
  });
});
