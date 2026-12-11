import { describe, expect, it } from 'vitest';
import { triggerModesOf, webhookReadyOf } from '../../src/providers/trigger-modes';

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
    ['a plugin with webhook and polling offers both', ['webhook', 'polling'], ['webhook', 'polling']],
    ['a plugin with webhook only still offers both', ['webhook'], ['webhook', 'polling']],
    ['a plugin without webhook offers polling only', ['polling'], ['polling']],
    ['a plugin with no intake offers polling only', [], ['polling']],
  ] as const)('%s', (_name, intake, modes) => {
    expect(triggerModesOf({ intake })).toEqual(modes);
  });
});
