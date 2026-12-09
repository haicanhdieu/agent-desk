import { describe, expect, it } from 'vitest';
import type { WebhookReason } from '@agentdesk/contracts';
import type { WebhookTargetRow } from '@agentdesk/db';
import type { ProviderRuntime } from '@agentdesk/plugin-sdk';
import { createProviderRegistry, type InstalledProvider } from '../../src/providers/registry';
import { stubProviderPackage } from '../../src/providers/testing';
import {
  connectionWebhookOf,
  sideNeedsWarning,
  sideRegistrationOf,
  targetOutcomeOf,
  triggerModesOf,
  webhookDeliveryOf,
  webhookFactsOf,
  webhookReasonOf,
} from '../../src/providers/trigger-modes';

const deps = () => ({
  config: {},
  fetch: globalThis.fetch,
  now: () => new Date(),
  publicOrigin: 'http://localhost',
  log: { warn: () => undefined },
});

function install(o: { intake?: ('webhook' | 'polling')[]; runtime?: Partial<ProviderRuntime> }): InstalledProvider {
  const reg = createProviderRegistry({
    enabled: ['alpha-code'],
    packages: [stubProviderPackage({ id: 'alpha', ...o })],
    deps,
    log: { warn: () => undefined },
  });
  const p = reg.get('alpha');
  if (!p) throw new Error('alpha not installed');
  return p;
}

const connect = (over: object): ProviderRuntime['connect'] => ({
  startConnect: async () => ({ url: 'x' }),
  completeConnect: async () => {
    throw new Error('unused');
  },
  checkConnection: async () => 'ok',
  ...over,
});

const form = { kind: 'form', actsAsPerson: false } as const;
const app = { kind: 'redirect', actsAsPerson: false } as const;
const person = { kind: 'redirect', actsAsPerson: true } as const;
const NOW = new Date('2026-01-01T00:00:00Z');

function row(over: Partial<WebhookTargetRow>): WebhookTargetRow {
  return {
    orgId: 'o',
    connectionId: 'c',
    path: 'a/b',
    status: 'registered',
    reason: null,
    checkedAt: NOW,
    ...over,
  };
}

describe('webhookDeliveryOf', () => {
  const perTarget = {
    connect: connect({ registerWebhookTarget: async () => ({ status: 'registered', scope: 'target' }) }),
  };

  it('a registering plugin with a form method is per_target', () => {
    expect(webhookDeliveryOf(install({ runtime: perTarget }), form)).toBe('per_target');
  });

  it('a registering plugin with a redirect that acts as a person is per_target', () => {
    expect(webhookDeliveryOf(install({ runtime: perTarget }), person)).toBe('per_target');
  });

  it('the deprecated registerWebhook counts as registering', () => {
    const runtime = { connect: connect({ registerWebhook: async () => undefined }) };
    expect(webhookDeliveryOf(install({ runtime }), form)).toBe('per_target');
  });

  it('an App-style redirect with a webhook part that can say deploymentReady is app_level', () => {
    const runtime = {
      webhook: { deploymentReady: () => false, verifyWebhook: async () => ({ ok: true }) },
    } as unknown as Partial<ProviderRuntime>;
    expect(webhookDeliveryOf(install({ runtime }), app)).toBe('app_level');
  });

  it('an App-style redirect without deploymentReady is none', () => {
    expect(webhookDeliveryOf(install({ runtime: perTarget }), app)).toBe('none');
  });

  it('a plugin that cannot register is none', () => {
    expect(webhookDeliveryOf(install({}), form)).toBe('none');
  });

  it('an unknown method is none', () => {
    expect(webhookDeliveryOf(install({ runtime: perTarget }), null)).toBe('none');
  });

  it('a manifest whose intake has no webhook is none', () => {
    expect(webhookDeliveryOf(install({ intake: ['polling'], runtime: perTarget }), form)).toBe('none');
  });
});

describe('connectionWebhookOf', () => {
  it.each([
    ['per_target, no reason', { delivery: 'per_target', connectionReason: null, deploymentReady: false }, true, null],
    [
      'per_target with a connection reason',
      { delivery: 'per_target', connectionReason: 'secret_missing', deploymentReady: false },
      false,
      'secret_missing',
    ],
    ['app_level ready', { delivery: 'app_level', connectionReason: null, deploymentReady: true }, true, null],
    [
      'app_level not ready',
      { delivery: 'app_level', connectionReason: null, deploymentReady: false },
      false,
      'deployment_not_ready',
    ],
    ['none', { delivery: 'none', connectionReason: null, deploymentReady: true }, false, null],
  ] as const)('%s', (_name, input, available, reason) => {
    expect(connectionWebhookOf(input)).toEqual({ delivery: input.delivery, available, reason });
  });
});

describe('triggerModesOf', () => {
  const base = {
    intake: ['webhook', 'polling'],
    delivery: 'per_target',
    deploymentReady: false,
    connectionReason: null,
    target: null,
  } as const;

  it.each([
    ['intake without webhook → polling only', { ...base, intake: ['polling'] }, ['polling'], null],
    ['per_target, no reason, no row → both modes, webhookReason null', base, ['webhook', 'polling'], null],
    [
      'per_target, failed row unavailable → both modes, webhookReason unavailable',
      { ...base, target: { status: 'failed', reason: 'unavailable' } },
      ['webhook', 'polling'],
      'unavailable',
    ],
    [
      'per_target, skipped row no_permission → both modes, reason no_permission',
      { ...base, target: { status: 'skipped', reason: 'no_permission' } },
      ['webhook', 'polling'],
      'no_permission',
    ],
    [
      'per_target, registered row → both modes, no reason',
      { ...base, target: { status: 'registered', reason: null } },
      ['webhook', 'polling'],
      null,
    ],
    [
      'per_target, connection webhook_reason secret_missing → polling only, reason secret_missing',
      { ...base, connectionReason: 'secret_missing' },
      ['polling'],
      'secret_missing',
    ],
    [
      'app_level ready → both modes',
      { ...base, delivery: 'app_level', deploymentReady: true },
      ['webhook', 'polling'],
      null,
    ],
    [
      'app_level not ready → polling only, deployment_not_ready',
      { ...base, delivery: 'app_level', deploymentReady: false },
      ['polling'],
      'deployment_not_ready',
    ],
    ['none → polling only', { ...base, delivery: 'none' }, ['polling'], null],
  ] as const)('%s', (_name, input, modes, webhookReason) => {
    expect(triggerModesOf(input)).toEqual({ modes, webhookReason });
  });
});

describe('sideRegistrationOf', () => {
  const base = { mode: 'webhook', delivery: 'per_target', deploymentReady: false, connectionReason: null } as const;

  it('app_level is not_applicable, with deployment_not_ready when not ready', () => {
    expect(sideRegistrationOf({ ...base, delivery: 'app_level', deploymentReady: true, target: null })).toEqual({
      status: 'not_applicable',
      reason: null,
      checkedAt: null,
    });
    expect(sideRegistrationOf({ ...base, delivery: 'app_level', target: null })).toEqual({
      status: 'not_applicable',
      reason: 'deployment_not_ready',
      checkedAt: null,
    });
  });

  it('a Webhook side with no row is pending', () => {
    expect(sideRegistrationOf({ ...base, target: null })).toEqual({ status: 'pending', reason: null, checkedAt: null });
  });

  it('a row gives its status, reason and checkedAt', () => {
    expect(sideRegistrationOf({ ...base, target: row({ status: 'failed', reason: 'rate_limited' }) })).toEqual({
      status: 'failed',
      reason: 'rate_limited',
      checkedAt: NOW.toISOString(),
    });
  });

  it('a connection reason gives skipped with that reason', () => {
    expect(sideRegistrationOf({ ...base, connectionReason: 'key_not_deployment', target: null })).toEqual({
      status: 'skipped',
      reason: 'key_not_deployment',
      checkedAt: null,
    });
  });

  it('a Polling side with no row is not_applicable, not pending', () => {
    expect(sideRegistrationOf({ ...base, mode: 'polling', target: null })).toEqual({
      status: 'not_applicable',
      reason: null,
      checkedAt: null,
    });
  });

  it('a Polling side keeps the connection-wide reason so the screen can say why Webhook is unavailable', () => {
    expect(sideRegistrationOf({ ...base, mode: 'polling', connectionReason: 'secret_missing', target: null })).toEqual({
      status: 'skipped',
      reason: 'secret_missing',
      checkedAt: null,
    });
  });

  it('a Webhook side on a connection that cannot deliver webhooks is skipped with a reason', () => {
    expect(sideRegistrationOf({ ...base, delivery: 'none', target: null })).toEqual({
      status: 'skipped',
      reason: 'unavailable',
      checkedAt: null,
    });
    expect(sideRegistrationOf({ ...base, delivery: 'none', connectionReason: 'no_permission', target: null })).toEqual({
      status: 'skipped',
      reason: 'no_permission',
      checkedAt: null,
    });
  });
});

describe('sideNeedsWarning', () => {
  const r = (
    status: 'registered' | 'failed' | 'skipped' | 'pending' | 'not_applicable',
    reason: WebhookReason | null = null,
  ) => ({ status, reason, checkedAt: null });

  it.each([
    ['failed Webhook side', r('failed'), 'webhook', true],
    ['skipped Webhook side', r('skipped'), 'webhook', true],
    ['not_applicable with deployment_not_ready', r('not_applicable', 'deployment_not_ready'), 'webhook', true],
    ['pending Webhook side', r('pending'), 'webhook', false],
    ['registered Webhook side', r('registered'), 'webhook', false],
    ['failed Polling side', r('failed'), 'polling', false],
    ['skipped Polling side', r('skipped'), 'polling', false],
  ] as const)('%s → %s', (_name, reg, mode, expected) => {
    expect(sideNeedsWarning(reg, mode)).toBe(expected);
  });
});

describe('webhookFactsOf', () => {
  const registers = install({
    runtime: { connect: connect({ registerWebhookTarget: async () => ({ status: 'registered', scope: 'target' }) }) },
  });

  it('a form method on a registering plugin is per_target, with the stored reason', () => {
    expect(webhookFactsOf({ config: { method: 'token' }, webhookReason: 'no_permission' }, registers)).toEqual({
      delivery: 'per_target',
      deploymentReady: false,
      connectionReason: 'no_permission',
    });
  });

  it('no row or no provider is none, and an unknown reason is null', () => {
    expect(webhookFactsOf(undefined, registers).delivery).toBe('none');
    expect(webhookFactsOf({ config: { method: 'token' }, webhookReason: null }, null).delivery).toBe('none');
    expect(webhookFactsOf({ config: {}, webhookReason: 'made_up' }, registers)).toMatchObject({
      delivery: 'none',
      connectionReason: null,
    });
  });
});

describe('targetOutcomeOf and webhookReasonOf', () => {
  it('maps a stored row, treating an unknown status as failed and an unknown reason as null', () => {
    expect(targetOutcomeOf({ status: 'skipped', reason: 'no_permission' })).toEqual({
      status: 'skipped',
      reason: 'no_permission',
    });
    expect(targetOutcomeOf({ status: 'weird', reason: 'nope' })).toEqual({ status: 'failed', reason: null });
    expect(webhookReasonOf(null)).toBeNull();
    expect(webhookReasonOf('rate_limited')).toBe('rate_limited');
  });
});
