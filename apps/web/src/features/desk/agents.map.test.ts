import type { AgentDto, AgentPluginDto } from '@agentdesk/contracts';
import { describe, expect, it } from 'vitest';
import {
  agentCapabilitiesFor,
  agentCapabilitiesOf,
  agentKindOf,
  agentKindViewsOf,
  providerPickerChoicesOf,
} from '@/mocks/agent';
import { agentsFixture } from '@/mocks/dto/agents';
import { agentPluginDtos } from '@/mocks/dto/plugins';
import { toAgentRowView } from './agents.map';

const claude: AgentDto = {
  ...(agentsFixture[0] as AgentDto),
  name: 'Claude - Work',
  provider: 'claude',
  accountLabel: 'work@harbor.example',
  isDefault: true,
  credential: { set: true, type: 'oauth_token', updatedAt: '2026-11-01T10:00:00.000Z', setBy: 'kim-hale' },
  lastTest: { status: 'ok', at: '2026-11-02T10:00:00.000Z' },
};

describe('toAgentRowView', () => {
  it('shows the name, provider, account, sign-in, model, default flag and the Ready status', () => {
    expect(toAgentRowView(claude)).toEqual({
      id: claude.id,
      name: 'Claude - Work',
      logo: 'claude',
      providerLabel: 'Claude Code',
      detail: 'Claude Code . work@harbor.example . Subscription token',
      model: claude.model,
      isDefault: true,
      status: { tone: 'ok', text: 'Ready' },
    });
  });

  it('a rejected credential reads "Credential rejected" in the error tone', () => {
    const row = toAgentRowView({ ...claude, lastTest: { status: 'rejected', at: '2026-11-02T10:00:00.000Z' } });
    expect(row.status).toEqual({ tone: 'err', text: 'Credential rejected' });
  });

  it('OpenCode with no credential reads "No credential" and "No sign-in", neutral', () => {
    const row = toAgentRowView({
      ...claude,
      provider: 'opencode',
      accountLabel: null,
      isDefault: false,
      credential: { set: false, type: null, updatedAt: null, setBy: null },
      lastTest: null,
    });
    expect(row.detail).toBe('OpenCode . No sign-in');
    expect(row.status).toEqual({ tone: 'off', text: 'No credential' });
    expect(row.isDefault).toBe(false);
  });

  it('Claude with no credential needs one', () => {
    const row = toAgentRowView({ ...claude, credential: { set: false, type: null, updatedAt: null, setBy: null } });
    expect(row.status).toEqual({ tone: 'warn', text: 'Needs credential' });
  });
});

describe('agent plugin helpers (the pickers read the effective plugins)', () => {
  const [claudePlugin, codexPlugin, opencodePlugin] = agentPluginDtos;

  it('agentKindOf names the kind of a known plugin id and nothing for another id', () => {
    expect(agentKindOf('codex')).toBe('codex');
    expect(agentKindOf('some-new-agent')).toBeUndefined();
  });

  it('agentKindViewsOf builds one view per enabled plugin from its own capability data, in the given order', () => {
    const views = agentKindViewsOf([opencodePlugin as AgentPluginDto, claudePlugin as AgentPluginDto]);
    expect(views.map((v) => v.kind)).toEqual(['opencode', 'claude']);
    expect(views[0]).toMatchObject({
      label: 'OpenCode',
      logo: 'opencode',
      credentialOptional: true,
      builtinModels: opencodePlugin?.capabilities.builtinModels,
    });
  });

  it('agentKindViewsOf and providerPickerChoicesOf show a plugin id the fixtures do not know, with its own data', () => {
    const unknown = {
      ...(claudePlugin as AgentPluginDto),
      id: 'some-new-agent',
      displayName: 'Some New',
      logo: 'some-logo',
      capabilities: { ...(claudePlugin as AgentPluginDto).capabilities, label: 'Some New Agent' },
    };
    expect(agentKindViewsOf([unknown])).toEqual([
      expect.objectContaining({ kind: 'some-new-agent', label: 'Some New Agent', logo: 'some-logo' }),
    ]);
    expect(providerPickerChoicesOf([unknown])[0]).toEqual({
      kind: 'some-new-agent',
      label: 'Some New Agent',
      logo: 'some-logo',
      available: true,
    });
  });

  it('agentKindViewsOf keeps the saved agent provider when its plugin is not in the list', () => {
    const views = agentKindViewsOf([claudePlugin as AgentPluginDto], 'gone-agent');
    expect(views.map((v) => v.kind)).toEqual(['claude', 'gone-agent']);
    expect(views[1]).toMatchObject({ label: 'gone-agent', credentialOptional: false, credentialTypes: [] });
  });

  it.each(['claude', 'codex', 'opencode'])(
    'a saved %s agent whose plugin is not in the list gets no guide from the mock catalog',
    (provider) => {
      const view = agentKindViewsOf([], provider).find((v) => v.kind === provider);
      expect(view?.credentialTypes.length).toBeGreaterThan(0);
      expect(view?.credentialTypes.filter((t) => t.guide !== undefined)).toEqual([]);
      expect(view?.noCredentialGuide).toBeUndefined();
    },
  );

  it('a row for an agent whose provider is in no list renders without throwing', () => {
    const row = toAgentRowView({ ...claude, provider: 'some-new-agent', accountLabel: null });
    expect(row.providerLabel).toBe('some-new-agent');
    expect(row.status).toEqual({ tone: 'ok', text: 'Ready' });
  });

  it('a row takes the label and logo of an unknown provider from the effective plugin list', () => {
    const unknown = {
      ...(claudePlugin as AgentPluginDto),
      id: 'some-new-agent',
      logo: 'some-logo',
      capabilities: { ...(claudePlugin as AgentPluginDto).capabilities, label: 'Some New Agent' },
    };
    const row = toAgentRowView({ ...claude, provider: 'some-new-agent' }, [unknown]);
    expect(row.providerLabel).toBe('Some New Agent');
    expect(row.logo).toBe('some-logo');
  });

  it('providerPickerChoicesOf lists the enabled plugins as available cards, then the Coming-soon chips', () => {
    const choices = providerPickerChoicesOf([codexPlugin as AgentPluginDto]);
    expect(choices[0]).toEqual({ kind: 'codex', label: 'OpenAI Codex', logo: 'codex', available: true });
    expect(choices.slice(1).every((c) => !c.available)).toBe(true);
    expect(choices.some((c) => c.kind === 'claude')).toBe(false);
  });

  it('agentCapabilitiesOf prefers the plugin data, keeps a known kind readable when its plugin is off, and has none for an unknown id', () => {
    const changed = { ...(codexPlugin as AgentPluginDto) };
    changed.capabilities = { ...changed.capabilities, effortLevels: ['low'] };
    expect(agentCapabilitiesOf('codex', [changed])?.effortLevels).toEqual(['low']);
    expect(agentCapabilitiesOf('codex', [])?.label).toBe('OpenAI Codex');
    expect(agentCapabilitiesOf('some-new-agent', [])).toBeUndefined();
    expect(agentCapabilitiesFor('some-new-agent', []).label).toBe('some-new-agent');
  });
});

describe('toAgentRowView on a deployment that refuses a sign-in type', () => {
  const plugins = agentPluginDtos.map((p) => ({
    ...p,
    capabilities: {
      ...p.capabilities,
      credentialTypes: p.capabilities.credentialTypes.map((t) => ({ ...t, runsRefused: t.type === 'auth_json' })),
    },
  }));
  const saved = (type: 'auth_json' | 'api_key'): AgentDto => ({
    ...claude,
    provider: 'codex',
    credential: { set: true, type, updatedAt: '2026-11-01T10:00:00.000Z', setBy: 'kim-hale' },
  });

  it('marks an agent saved with a refused type, and no other', () => {
    expect(toAgentRowView(saved('auth_json'), plugins).runsRefused).toBe(true);
    expect(toAgentRowView(saved('api_key'), plugins)).not.toHaveProperty('runsRefused');
    expect(toAgentRowView(saved('auth_json'), agentPluginDtos)).not.toHaveProperty('runsRefused');
  });
});
