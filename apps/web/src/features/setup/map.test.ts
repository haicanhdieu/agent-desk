import type { AgentDto, ProjectConnectionDto, RuleDto, TriggerSideDto } from '@agentdesk/contracts';
import { describe, expect, it } from 'vitest';
import { agentsFixture } from '@/mocks/dto/agents';
import { setupConnections } from '@/mocks/dto/boards';
import { agentPluginDtos } from '@/mocks/dto/plugins';
import { providerFixtures } from '@/mocks/dto/providers';
import { ruleFixtures } from '@/mocks/dto/rules';
import { credentialDetail, lastEvent, readySidesOf, ruleWhere, triggerModesFor } from './map';

const base = agentsFixture[0];
if (!base) throw new Error('agent fixture missing');

const capabilitiesOf = (id: string) => {
  const plugin = agentPluginDtos.find((p) => p.id === id);
  if (!plugin) throw new Error(`no fixture plugin ${id}`);
  return plugin.capabilities;
};

const agentOf = (provider: AgentDto['provider'], model: string, set = true): AgentDto => ({
  ...base,
  provider,
  model,
  credential: set
    ? {
        set: true,
        type: capabilitiesOf(provider).credentialTypes[0]?.type ?? null,
        updatedAt: null,
        setBy: null,
      }
    : { set: false, type: null, updatedAt: null, setBy: null },
});

describe('credentialDetail', () => {
  it.each(['claude', 'codex', 'opencode'] as const)(
    '%s with a model reads "<label>, <model>" from the plugin capabilities',
    (kind) => {
      expect(credentialDetail(agentOf(kind, 'some-model'))).toBe(`${capabilitiesOf(kind).label}, some-model`);
    },
  );

  it('reads the label from the effective plugin when it is given', () => {
    const renamed = agentPluginDtos.map((p) =>
      p.id === 'codex' ? { ...p, capabilities: { ...p.capabilities, label: 'Codex CLI' } } : p,
    );
    expect(credentialDetail(agentOf('codex', 'm'), undefined, renamed)).toBe('Codex CLI, m');
  });

  it('uses the model it is given over the agent row', () => {
    expect(credentialDetail(agentOf('codex', 'old'), 'gpt-6-sol')).toBe('OpenAI Codex, gpt-6-sol');
  });

  it('OpenCode with a model reads "OpenCode, <model>"', () => {
    expect(credentialDetail(agentOf('opencode', 'anthropic/claude-sonnet-4-5'))).toBe(
      'OpenCode, anthropic/claude-sonnet-4-5',
    );
  });

  it('OpenCode with no model reads "OpenCode", with or without a credential', () => {
    expect(credentialDetail(agentOf('opencode', ''))).toBe('OpenCode');
    expect(credentialDetail(agentOf('opencode', '', false))).toBe('OpenCode');
  });

  it.each(['claude', 'codex'] as const)('%s with no credential has no detail', (kind) => {
    expect(credentialDetail(agentOf(kind, 'm', false))).toBeUndefined();
  });
});

describe('repository and board pickers', () => {
  const { jiraWorking } = setupConnections;

  it('offers only the intake modes the board provider declares', () => {
    const pollingOnly = providerFixtures.map((p) => (p.id === 'jira' ? { ...p, intake: ['polling' as const] } : p));
    expect(triggerModesFor(pollingOnly, jiraWorking)).toEqual(['polling']);
    expect(triggerModesFor(providerFixtures, jiraWorking)).toEqual(['webhook', 'polling']);
    expect(triggerModesFor(providerFixtures, setupConnections.trelloWorking)).toEqual(['webhook', 'polling']);
  });

  it('offers no mode without a board connection or for a provider that is not installed', () => {
    expect(triggerModesFor(providerFixtures, undefined)).toEqual([]);
    expect(triggerModesFor([], jiraWorking)).toEqual([]);
  });
});

describe('readySidesOf', () => {
  const now = new Date('2026-12-08T14:02:00.000Z');
  const side = (over: Partial<TriggerSideDto>): TriggerSideDto => ({
    mode: 'webhook',
    modes: ['webhook', 'polling'],
    webhookReady: { ready: true, reason: null },
    webhook: { lastEventAt: null, lastEventAction: null },
    polling: null,
    ...over,
  });
  const intervals = { pollIntervalSeconds: 300, codePollIntervalSeconds: 600 } as const;

  it('is null when the project has no repository side', () => {
    expect(readySidesOf(intervals, { ...side({}), code: null }, now)).toBeNull();
  });

  it('gives a trigger row and a listening part per side when the sides differ', () => {
    const connection: ProjectConnectionDto = {
      ...side({}),
      code: side({
        mode: 'polling',
        webhook: null,
        polling: {
          intervalSeconds: 600,
          lastCheckedAt: '2026-12-08T14:01:40.000Z',
          lastError: null,
          pausedReason: null,
          nextPollAt: null,
        },
      }),
    };
    const out = readySidesOf(intervals, connection, now);
    expect(out?.triggers).toEqual([
      { label: 'Repository trigger', value: 'Polling every 10 min' },
      { label: 'Board trigger', value: 'Webhook' },
    ]);
    expect(out?.lastEvent).toEqual({
      sides: [
        { label: 'Board', text: 'Webhook set up, no comment yet' },
        { label: 'Repository', text: 'last checked just now (polling)' },
      ],
    });
  });

  it('a side with no automatic trigger says so in its row and its listening part', () => {
    const off = side({ mode: 'none', webhook: null });
    const out = readySidesOf(intervals, { ...off, code: side({}) }, now);
    expect(out?.triggers[1]).toEqual({ label: 'Board trigger', value: 'No automatic trigger' });
    expect(out?.lastEvent.sides[0]).toEqual({ label: 'Board', text: 'no automatic trigger' });
    expect(lastEvent({ ...off, code: null }, now)).toEqual({ mode: 'none', at: '' });
  });

  // A saved Webhook side that is not ready is not "set up": the line says there is no webhook.
  it.each(['not_configured', 'deployment_not_ready'] as const)(
    'a Webhook side that is not ready (%s) reads as no webhook',
    (reason) => {
      const connection: ProjectConnectionDto = {
        ...side({ webhookReady: { ready: false, reason } }),
        code: side({}),
      };
      const out = readySidesOf(intervals, connection, now);
      expect(out?.lastEvent.sides[0]).toEqual({ label: 'Board', text: 'no webhook' });
      expect(out?.lastEvent.sides[1]).toEqual({ label: 'Repository', text: 'Webhook set up, no comment yet' });
    },
  );
});

describe('ruleWhere', () => {
  const ruleOf = (trigger: RuleDto['trigger']): RuleDto => {
    const first = ruleFixtures[0];
    if (!first) throw new Error('rule fixture missing');
    return { ...first, trigger };
  };

  it('reads the target and labels from the rule trigger', () => {
    expect(
      ruleWhere(ruleOf({ type: 'command', command: 'code-build', target: 'issue', labelFilter: ['user-story'] })),
    ).toBe('on issues labelled user-story');
    expect(ruleWhere(ruleOf({ type: 'command', command: 'code-review', target: 'pr', labelFilter: [] }))).toBe(
      'on pull requests',
    );
  });

  it('says nothing for a schedule trigger, which has no target or labels', () => {
    expect(ruleWhere(ruleOf({ type: 'schedule', cron: '0 9 * * 1-5', timeZone: 'UTC' }))).toBe('');
  });
});
