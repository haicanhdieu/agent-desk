import { describe, expect, it } from 'vitest';
import { CreateSetupTestRequest, PluginsDto, PluginState, SetupTestDto } from './setup';

describe('PluginsDto without a store allowlist', () => {
  const plugin = { id: 'a@acme', name: 'a', store: 'acme' };

  it('knows no blocked state', () => {
    expect(PluginState.safeParse('blocked').success).toBe(false);
    expect(PluginState.safeParse('will_install').success).toBe(true);
  });

  it('names the settings file it previews, or null when the default agent has none to preview', () => {
    const base = { plugins: [], settingsError: null };
    expect(PluginsDto.safeParse({ ...base, settingsPath: '.claude/settings.json' }).success).toBe(true);
    expect(PluginsDto.safeParse({ ...base, settingsPath: null }).success).toBe(true);
    expect(PluginsDto.safeParse(base).success).toBe(false);
  });

  it('carries no list of stores', () => {
    const dto = {
      plugins: [{ ...plugin, state: 'will_install' }],
      settingsPath: '.claude/settings.json',
      settingsError: null,
    };
    expect(PluginsDto.parse({ ...dto, approvedStores: ['acme'] })).toEqual(dto);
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
