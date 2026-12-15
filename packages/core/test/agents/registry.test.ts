import { describe, expect, it, vi } from 'vitest';
import { claudeAgent } from '@agentdesk/plugin-claude-agent';
import { codexAgent } from '@agentdesk/plugin-codex-agent';
import { opencodeAgent } from '@agentdesk/plugin-opencode-agent';
import { CONTRACT_VERSION, agentPluginId, type AgentPackage } from '@agentdesk/plugin-sdk';
import { createAgentRegistry } from '../../src/agents/registry';

function pkg(id: string, contractVersion: string = CONTRACT_VERSION): AgentPackage {
  return {
    manifest: {
      id,
      contractVersion,
      displayName: id,
      logo: `logos/${id}.svg`,
      capabilities: {
        label: id,
        credentialTypes: [{ type: 'api_key', label: 'Key', valueLabel: 'Key', help: 'help' }],
        baseUrl: null,
        modelHelp: 'help',
        supportsMaxTurns: false,
        credentialOptional: false,
        modelOptional: false,
        builtinModels: [],
        effortLevels: [],
      },
      secretShapes: [],
    },
    create: () => {
      throw new Error('not used');
    },
  };
}

describe('agent registry with the real agent packages', () => {
  it('registers the packages named by their plugin ids', () => {
    const reg = createAgentRegistry({
      enabled: ['claude-agent', 'codex-agent', 'opencode-agent'],
      packages: [claudeAgent, codexAgent, opencodeAgent],
      log: { warn: vi.fn() },
    });
    expect(reg.list().map((p) => agentPluginId(p.manifest))).toEqual(['claude-agent', 'codex-agent', 'opencode-agent']);
    expect(reg.get(claudeAgent.manifest.id)).toBe(claudeAgent);
  });

  it('leaves out a real package whose plugin id is not enabled', () => {
    const reg = createAgentRegistry({
      enabled: ['claude-agent'],
      packages: [claudeAgent, codexAgent, opencodeAgent],
      log: { warn: vi.fn() },
    });
    expect(reg.list().map((p) => agentPluginId(p.manifest))).toEqual(['claude-agent']);
  });
});

describe('agent registry', () => {
  it('returns an enabled package by id and lists them in package order', () => {
    const log = { warn: vi.fn() };
    const reg = createAgentRegistry({
      enabled: ['claude-agent', 'codex-agent'],
      packages: [pkg('claude'), pkg('codex')],
      log,
    });
    expect(reg.get('codex')?.manifest.id).toBe('codex');
    expect(reg.list().map((p) => p.manifest.id)).toEqual(['claude', 'codex']);
    expect(reg.get('missing')).toBeUndefined();
  });

  it('leaves out a package that is not in the enabled list', () => {
    const reg = createAgentRegistry({
      enabled: ['claude-agent', 'github-code'],
      packages: [pkg('claude'), pkg('codex')],
      log: { warn: vi.fn() },
    });
    expect(reg.get('codex')).toBeUndefined();
    expect(reg.list().map((p) => p.manifest.id)).toEqual(['claude']);
  });

  it('skips a package with another contract major and logs its id and version', () => {
    const log = { warn: vi.fn() };
    const reg = createAgentRegistry({
      enabled: ['old-agent', 'claude-agent'],
      packages: [pkg('old', '99.0.0'), pkg('claude')],
      log,
    });
    expect(reg.get('old')).toBeUndefined();
    expect(reg.list().map((p) => p.manifest.id)).toEqual(['claude']);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ agent: 'old', contractVersion: '99.0.0', supported: CONTRACT_VERSION }),
      expect.stringContaining('left out'),
    );
  });
});
