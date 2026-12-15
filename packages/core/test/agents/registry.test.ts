import { describe, expect, it, vi } from 'vitest';
import { CONTRACT_VERSION, type AgentPackage } from '@agentdesk/plugin-sdk';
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

describe('agent registry', () => {
  it('returns an enabled package by id and lists them in package order', () => {
    const log = { warn: vi.fn() };
    const reg = createAgentRegistry({
      enabled: ['claude-agent', 'codex-agent'],
      packages: [pkg('claude-agent'), pkg('codex-agent')],
      log,
    });
    expect(reg.get('codex-agent')?.manifest.id).toBe('codex-agent');
    expect(reg.list().map((p) => p.manifest.id)).toEqual(['claude-agent', 'codex-agent']);
    expect(reg.get('missing-agent')).toBeUndefined();
  });

  it('leaves out a package that is not in the enabled list', () => {
    const reg = createAgentRegistry({
      enabled: ['claude-agent', 'github-code'],
      packages: [pkg('claude-agent'), pkg('codex-agent')],
      log: { warn: vi.fn() },
    });
    expect(reg.get('codex-agent')).toBeUndefined();
    expect(reg.list().map((p) => p.manifest.id)).toEqual(['claude-agent']);
  });

  it('skips a package with another contract major and logs its id and version', () => {
    const log = { warn: vi.fn() };
    const reg = createAgentRegistry({
      enabled: ['old-agent', 'claude-agent'],
      packages: [pkg('old-agent', '99.0.0'), pkg('claude-agent')],
      log,
    });
    expect(reg.get('old-agent')).toBeUndefined();
    expect(reg.list().map((p) => p.manifest.id)).toEqual(['claude-agent']);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ agent: 'old-agent', contractVersion: '99.0.0', supported: CONTRACT_VERSION }),
      expect.stringContaining('left out'),
    );
  });
});
