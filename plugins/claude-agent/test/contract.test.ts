import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runAgentContractSuite, runAgentRunnerContractSuite } from '@agentdesk/plugin-sdk/testkit';
import { AgentRunnerSpec } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { claudeAgent } from '../src';

const models = (): Response =>
  new Response(JSON.stringify({ data: [{ id: 'sonnet', display_name: 'Sonnet' }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

runAgentContractSuite(claudeAgent, {
  transport: { fetch: (() => Promise.resolve(models())) as typeof fetch },
  credential: { type: 'api_key', value: 'sk-ant-api03-abcdefghij0123456789' },
  baseUrl: 'https://gw.example.com',
});

runAgentRunnerContractSuite({ runnerDir: join(import.meta.dirname, '..', 'runner') });

describe('claude manifest host fields', () => {
  it('declares the skill folder, reserved env prefixes and plugin settings the host used to hard-code', () => {
    expect(claudeAgent.manifest).toMatchObject({
      skillFolder: '.claude/skills',
      reservedEnvPrefixes: ['ANTHROPIC_', 'CLAUDE_'],
      agentPlugins: {
        settingsPath: '.claude/settings.json',
        defaultStores: ['claude-plugins-official', 'anthropic-plugin-directory'],
      },
    });
  });
});

describe('claude runner pin', () => {
  it('runner.json installs the pinned release', () => {
    const file = join(import.meta.dirname, '..', 'runner', 'runner.json');
    const spec = AgentRunnerSpec.parse(JSON.parse(readFileSync(file, 'utf8')));
    expect(spec.install.version).toBe('2.1.357');
  });
});
