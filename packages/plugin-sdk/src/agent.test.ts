import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  AgentCapabilitiesSchema,
  agentPluginId,
  defineAgentPackage,
  type AgentManifest,
  type AgentPackage,
} from './agent';
import { CONTRACT_VERSION } from './version';
import { recordedTransport, runAgentContractSuite } from './testkit';

const manifest: AgentManifest = {
  id: 'claude',
  contractVersion: CONTRACT_VERSION,
  displayName: 'Claude Code',
  logo: 'claude',
  capabilities: {
    label: 'Claude Code',
    credentialTypes: [{ type: 'api_key', label: 'API key', valueLabel: 'API key', help: 'Billed per token.' }],
    baseUrl: { help: 'Optional.', requiredFor: [] },
    modelHelp: 'Sent as typed.',
    supportsMaxTurns: true,
    credentialOptional: false,
    modelOptional: false,
    builtinModels: [{ id: 'sonnet', label: 'sonnet' }],
    effortLevels: ['low', 'high'],
  },
  pricing: { provider: 'anthropic' },
  secretShapes: ['sk-ant-[A-Za-z0-9_-]{8,}'],
  skillFolder: '.claude/skills',
  reservedEnvPrefixes: ['ANTHROPIC_'],
};

const pkg = (m: unknown): AgentPackage => ({
  manifest: m as AgentManifest,
  create: ({ fetch }) => ({
    credentialEnv: (type) => (type === 'api_key' ? 'ANTHROPIC_API_KEY' : null),
    launchEnv: ({ model, effort }) => [
      { name: 'AGENT_MODEL', value: model },
      ...(effort ? [{ name: 'AGENT_EFFORT', value: effort }] : []),
    ],
    listModels: async ({ credential }) => {
      const res = await fetch('https://api.example.com/v1/models', {
        headers: { 'x-api-key': credential.value },
      });
      if (!res.ok) throw new Error('agent models: rejected');
      const body = z.object({ data: z.array(z.object({ id: z.string() })) }).parse(await res.json());
      return body.data.map((m) => ({ id: m.id, label: m.id }));
    },
    checkConnection: async ({ credential }) => {
      if (!credential) return 'invalid';
      try {
        const res = await fetch('https://api.example.com/v1/models', {
          headers: { 'x-api-key': credential.value },
        });
        return res.ok ? 'ok' : 'rejected';
      } catch {
        return 'unreachable';
      }
    },
  }),
});

describe('defineAgentPackage', () => {
  it('returns a package with a valid manifest', () => {
    const p = pkg(manifest);
    expect(defineAgentPackage(p)).toBe(p);
  });

  it('rejects a bad id', () => {
    expect(() => defineAgentPackage(pkg({ ...manifest, id: 'Bad Id' }))).toThrow();
  });

  it('rejects a contract version with another major', () => {
    expect(() => defineAgentPackage(pkg({ ...manifest, contractVersion: '1.0.0' }))).toThrow();
  });
});

describe('sign-in file flags', () => {
  it('a credential type may say it is a sign-in file the broker was verified with', () => {
    const type = { type: 'auth_json', label: 'f', valueLabel: 'f', help: 'h', signInFile: true, brokerVerified: false };
    const capabilities = { ...manifest.capabilities, credentialTypes: [type] };
    expect(AgentCapabilitiesSchema.parse(capabilities).credentialTypes[0]).toEqual(type);
  });
});

describe('agentPluginId', () => {
  it('returns claude-agent for id claude', () => {
    expect(agentPluginId(manifest)).toBe('claude-agent');
  });
});

describe('runAgentContractSuite', () => {
  const transport = recordedTransport([
    { method: 'GET', url: 'https://api.example.com/v1/models', status: 200, body: { data: [{ id: 'sonnet' }] } },
  ]);
  runAgentContractSuite(pkg(manifest), {
    transport,
    credential: { type: 'api_key', value: 'sk-ant-abcdefgh12345678' },
    baseUrl: null,
  });
});
