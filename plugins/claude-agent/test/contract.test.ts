import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { guideProblems, runAgentContractSuite, runAgentRunnerContractSuite } from '@agentdesk/plugin-sdk/testkit';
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
    });
    expect(claudeAgent.manifest.agentPlugins).toStrictEqual({ settingsPath: '.claude/settings.json' });
    expect(claudeAgent.manifest.pluginConfigPaths).toStrictEqual(['.claude/settings.json']);
  });
});

describe('claude runner pin', () => {
  it('runner.json installs the pinned release', () => {
    const file = join(import.meta.dirname, '..', 'runner', 'runner.json');
    const spec = AgentRunnerSpec.parse(JSON.parse(readFileSync(file, 'utf8')));
    expect(spec.install.version).toBe('2.1.357');
  });
});

describe('claude credential guides', () => {
  it('names the project setup step next to the Connections form', () => {
    for (const g of [sub, key]) {
      expect(g).toContain('**Add your agent**');
      expect(g).toContain('**Credential type**');
    }
  });

  it('says project setup has no name or account label field', () => {
    for (const g of [sub, key]) expect(g).toContain('There is no **Name** or **Account label** field there.');
  });

  const typeOf = (type: string) => claudeAgent.manifest.capabilities.credentialTypes.find((t) => t.type === type);
  const sub = typeOf('oauth_token')?.guide ?? '';
  const key = typeOf('api_key')?.guide ?? '';

  it('each type has a safe guide of its own', () => {
    for (const g of [sub, key]) expect(guideProblems(g)).toEqual([]);
    expect(sub).not.toBe(key);
  });

  it('each guide has its own steps for the value the manifest asks for', () => {
    for (const t of claudeAgent.manifest.capabilities.credentialTypes) {
      expect(t.guide).toContain(`- **${t.valueLabel ?? t.label}**`);
    }
  });

  it('both guides cover the API address, the secret and billing', () => {
    for (const g of [sub, key]) {
      expect(g).toMatch(/optional[^\n]*`https`|`https`[^\n]*optional/i); // BR-38
      expect(g).toMatch(/never shown again/i); // BR-41
      expect(g).toMatch(/bill/i); // BR-42
    }
  });

  it('the subscription guide says how to print the token', () => {
    for (const t of ['`claude setup-token`', 'one year', 'Pro', 'Max', 'Team', 'Enterprise', 'shown once']) {
      expect(sub).toContain(t); // BR-57
    }
    expect(sub).toMatch(/install or update Claude Code/i);
  });

  it('each guide has only its own credential setup', () => {
    expect(key).toContain('Anthropic Console'); // BR-58
    expect(sub).not.toContain('Anthropic Console'); // BR-46
    expect(key).not.toContain('claude setup-token');
  });
});
