import { describe, expect, it } from 'vitest';
import { triggerModesOf, webhookAvailableOf, webhookReadyOf } from '../../src/providers/trigger-modes';

const providerWith = (intake: string[], deploymentReady?: () => boolean, webhookSetup: unknown = {}) => ({
  manifest: { intake, webhookSetup },
  runtime: () => ({ webhook: deploymentReady ? { deploymentReady } : {} }),
});

describe('webhookAvailableOf', () => {
  it.each([
    ['no provider', null, false],
    ['a plugin without webhook intake', providerWith(['polling']), false],
    ['webhook intake but no webhook setup', providerWith(['webhook'], undefined, null), false],
    ['webhook intake with no deployment check', providerWith(['webhook']), true],
    ['webhook intake and the deployment ready', providerWith(['webhook'], () => true), true],
    ['webhook intake and the deployment not ready', providerWith(['webhook'], () => false), false],
  ] as const)('%s', (_name, provider, expected) => {
    expect(webhookAvailableOf(provider)).toBe(expected);
  });
});

const CONFIGURED = new Date('2026-12-11T00:00:00Z');

describe('webhookReadyOf', () => {
  it.each([
    ['configured and available is ready', { available: true, configuredAt: CONFIGURED }, { ready: true, reason: null }],
    [
      'available but never configured is not_configured',
      { available: true, configuredAt: null },
      { ready: false, reason: 'not_configured' },
    ],
    [
      'configured on a deployment that cannot take webhooks is deployment_not_ready',
      { available: false, configuredAt: CONFIGURED },
      { ready: false, reason: 'deployment_not_ready' },
    ],
    [
      'neither available nor configured is deployment_not_ready (the deployment reason wins)',
      { available: false, configuredAt: null },
      { ready: false, reason: 'deployment_not_ready' },
    ],
  ] as const)('%s', (_name, facts, expected) => {
    expect(webhookReadyOf(facts)).toEqual(expected);
  });
});

describe('triggerModesOf', () => {
  it.each([
    ['a plugin with webhook and polling offers both and none', ['webhook', 'polling'], ['webhook', 'polling', 'none']],
    ['a plugin with webhook only still offers both and none', ['webhook'], ['webhook', 'polling', 'none']],
    ['a plugin without webhook offers polling and none', ['polling'], ['polling', 'none']],
    ['a plugin with no intake offers polling and none', [], ['polling', 'none']],
  ] as const)('%s', (_name, intake, modes) => {
    expect(triggerModesOf({ intake })).toEqual(modes);
  });
});
