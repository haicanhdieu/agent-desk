import { describe, expect, it } from 'vitest';
import { CreateSetupTestRequest, PluginsDto, PluginState, SetupTestDto } from './setup';

describe('PluginsDto without a store allowlist', () => {
  const plugin = { id: 'a@acme', name: 'a', store: 'acme' };

  it('knows no blocked state', () => {
    expect(PluginState.safeParse('blocked').success).toBe(false);
    expect(PluginState.safeParse('will_install').success).toBe(true);
  });

  it('names the settings file it previews, or null when the default agent has none to preview', () => {
    const base = { plugins: [], settingsError: null, agents: [] };
    expect(PluginsDto.safeParse({ ...base, settingsPath: '.claude/settings.json' }).success).toBe(true);
    expect(PluginsDto.safeParse({ ...base, settingsPath: null }).success).toBe(true);
    expect(PluginsDto.safeParse(base).success).toBe(false);
  });

  it('carries no list of stores', () => {
    const dto = {
      plugins: [{ ...plugin, state: 'will_install' }],
      settingsPath: '.claude/settings.json',
      settingsError: null,
      agents: [],
    };
    expect(PluginsDto.parse({ ...dto, approvedStores: ['acme'] })).toEqual(dto);
  });
});

describe('PluginsDto entries per agent kind', () => {
  const entry = {
    kind: 'opencode',
    isDefault: false,
    status: 'listed',
    configPaths: ['opencode.json', 'opencode.jsonc'],
    foundPaths: ['opencode.json'],
    plugins: [{ id: 'a@acme', name: 'a', store: 'acme', state: 'will_install' }],
  };
  const dto = (agents: unknown) => ({ plugins: [], settingsPath: null, settingsError: null, agents });

  it('names each kind, the config files it reads, the ones the repo has and what will install', () => {
    expect(PluginsDto.parse(dto([entry])).agents).toEqual([entry]);
    expect(PluginsDto.safeParse({ plugins: [], settingsPath: null, settingsError: null }).success).toBe(false);
  });

  it('tells a listed config from a missing, an unreadable and an unpreviewable one', () => {
    for (const status of ['listed', 'no_config', 'unreadable', 'no_preview']) {
      expect(PluginsDto.safeParse(dto([{ ...entry, status }])).success).toBe(true);
    }
    expect(PluginsDto.safeParse(dto([{ ...entry, status: 'passed' }])).success).toBe(false);
  });

  it.each(['kind', 'isDefault', 'status', 'configPaths', 'foundPaths', 'plugins'])(
    'requires %s on an entry',
    (field) => {
      expect(PluginsDto.safeParse(dto([{ ...entry, [field]: undefined }])).success).toBe(false);
    },
  );

  it('carries no config text or plugin source address on an entry', () => {
    const plugin = { ...entry.plugins[0], source: 'https://example.com/a.git' };
    const extra = { ...entry, raw: '{}', plugins: [plugin] };
    expect(PluginsDto.parse(dto([extra])).agents).toEqual([entry]);
  });
});

describe('setup test agent', () => {
  const id = '00000000-0000-4000-8000-000000000001';

  it('takes an optional agent id, absent meaning the default agent', () => {
    expect(CreateSetupTestRequest.parse({ script: 'x' })).toEqual({ script: 'x' });
    expect(CreateSetupTestRequest.parse({ script: 'x', agentId: id })).toEqual({ script: 'x', agentId: id });
    expect(CreateSetupTestRequest.safeParse({ script: 'x', agentId: 'codex' }).success).toBe(false);
  });

  it('names the agent a test ran with, or null when it was not recorded', () => {
    const base = {
      id,
      projectId: id,
      runnerId: id,
      status: 'passed',
      scriptSha256: 'a'.repeat(64),
      matchesCurrentScript: true,
      checkoutSha: null,
      plugins: { installed: [], skipped: [], failed: [] },
      exitCode: 0,
      startedBy: 'sam',
      createdAt: '2026-01-01T00:00:00.000Z',
      finishedAt: null,
      endedAt: null,
    };
    const agent = { id, name: 'Reviewer', kind: 'codex' };
    expect(SetupTestDto.parse({ ...base, agent }).agent).toEqual(agent);
    expect(SetupTestDto.parse({ ...base, agent: null }).agent).toBeNull();
    expect(SetupTestDto.safeParse(base).success).toBe(false);
    expect(SetupTestDto.safeParse({ ...base, agent: { id, name: 'Reviewer' } }).success).toBe(false);
  });
});
