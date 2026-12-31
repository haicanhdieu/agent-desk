import { afterEach, describe, expect, it, vi } from 'vitest';
import { claudeAgent } from '@agentdesk/plugin-claude-agent';
import { codexAgent } from '@agentdesk/plugin-codex-agent';
import { geminiCliAgent } from '@agentdesk/plugin-gemini-cli-agent';
import { githubCopilotCliAgent } from '@agentdesk/plugin-github-copilot-cli-agent';
import { opencodeAgent } from '@agentdesk/plugin-opencode-agent';
import { CONTRACT_VERSION, agentPluginId, type AgentPackage } from '@agentdesk/plugin-sdk';
import { createAgentRegistry } from '../../src/agents/registry';
import { redact, setSecretShapes } from '../../src/redact';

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
      skillFolder: '.claude/skills',
      reservedEnvPrefixes: ['ANTHROPIC_'],
    },
    create: () => {
      throw new Error('not used');
    },
  };
}

describe('agent registry with the real agent packages', () => {
  it('registers the packages named by their plugin ids', () => {
    const reg = createAgentRegistry({
      enabled: ['claude-agent', 'codex-agent', 'opencode-agent', 'gemini-cli-agent', 'github-copilot-cli-agent'],
      packages: [claudeAgent, codexAgent, opencodeAgent, geminiCliAgent, githubCopilotCliAgent],
      log: { warn: vi.fn() },
    });
    expect(reg.list().map((p) => agentPluginId(p.manifest))).toEqual([
      'claude-agent',
      'codex-agent',
      'opencode-agent',
      'gemini-cli-agent',
      'github-copilot-cli-agent',
    ]);
    expect(reg.get(claudeAgent.manifest.id)).toBe(claudeAgent);
  });

  it('warns at boot when plugin ids are named but no agent is installed', () => {
    const warn = vi.fn();
    const reg = createAgentRegistry({ enabled: ['github-code'], packages: [claudeAgent], log: { warn } });
    expect(reg.list()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[1]).toContain('no agent plugin installed');
  });

  it('does not warn when an agent is installed, or when nothing is named', () => {
    const warn = vi.fn();
    createAgentRegistry({ enabled: ['claude-agent'], packages: [claudeAgent], log: { warn } });
    createAgentRegistry({ enabled: [], packages: [claudeAgent], log: { warn } });
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves out a real package whose plugin id is not enabled', () => {
    const reg = createAgentRegistry({
      enabled: ['claude-agent'],
      packages: [claudeAgent, codexAgent, opencodeAgent, geminiCliAgent, githubCopilotCliAgent],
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

describe('agent secret shapes', () => {
  afterEach(() => setSecretShapes([], 'agents'));

  it('masks a Google key or token that is not the run’s own', () => {
    createAgentRegistry({ enabled: ['gemini-cli-agent'], packages: [geminiCliAgent], log: { warn: vi.fn() } });
    // Built here so no scanner takes them for real ones.
    const found = [`AIza${'x'.repeat(35)}`, `ya29.${'y'.repeat(40)}`, `1//${'z'.repeat(43)}`];
    expect(redact(found.join(' '), [])).toBe('*** *** ***');
  });
});
