import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { guideProblems, runAgentContractSuite, runAgentRunnerContractSuite } from '@agentdesk/plugin-sdk/testkit';
import { AgentRunnerSpec } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { codexAgent } from '../src';
import { BUILTIN_MODELS } from '../src/manifest';

const runnerDir = join(import.meta.dirname, '..', 'runner');

runAgentContractSuite(codexAgent, {
  transport: [
    {
      method: 'GET',
      url: 'https://api.openai.com/v1/models',
      status: 200,
      body: { data: [{ id: 'gpt-6-sol' }, { id: 'o4-mini' }] },
    },
  ],
  credential: { type: 'api_key', value: 'sk-secret-key-123' },
  baseUrl: null,
});

runAgentRunnerContractSuite({ runnerDir });

describe('codex runner pin', () => {
  it('runner.json installs the version the spike recorded', () => {
    const spec = AgentRunnerSpec.parse(JSON.parse(readFileSync(join(runnerDir, 'runner.json'), 'utf8')));
    const spike = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'spike.json'), 'utf8')) as {
      pin: { package: string; version: string };
    };
    expect(spec.install.package).toBe(spike.pin.package);
    expect(spec.install.version).toBe(spike.pin.version);
    expect(spec.install.version).toBe('0.179.0');
  });
});

describe('codex sign-in file', () => {
  // The gate runs a whole sign-in through the broker (gate/spec.ts, case auth_json).
  it('is a sign-in file the broker is verified to serve', () => {
    const authJson = codexAgent.manifest.capabilities.credentialTypes.find((c) => c.type === 'auth_json');
    expect(authJson).toMatchObject({ signInFile: true, brokerVerified: true });
  });
});

describe('codex credential guides', () => {
  it('names the project setup step next to the Connections form', () => {
    for (const g of [file, key]) {
      expect(g).toContain('**Add your agent**');
      expect(g).toContain('**Credential type**');
    }
  });

  it('says project setup has no name or account label field', () => {
    for (const g of [file, key]) expect(g).toContain('There is no **Name** or **Account label** field there.');
  });

  const typeOf = (type: string) => codexAgent.manifest.capabilities.credentialTypes.find((t) => t.type === type);
  const file = typeOf('auth_json')?.guide ?? '';
  const key = typeOf('api_key')?.guide ?? '';

  it('each type has a safe guide of its own', () => {
    for (const g of [file, key]) expect(guideProblems(g)).toEqual([]);
    expect(file).not.toBe(key);
  });

  it('each guide has its own steps for the value the manifest asks for', () => {
    for (const t of codexAgent.manifest.capabilities.credentialTypes) {
      expect(t.guide).toContain(`- **${t.valueLabel ?? t.label}**`);
    }
  });

  it('both guides cover the models that need a key, the secret and billing', () => {
    const keyOnly = BUILTIN_MODELS.filter((m) => m.label.includes('(API key only)')).map((m) => m.id);
    expect(keyOnly.length).toBeGreaterThan(0);
    for (const g of [file, key]) {
      for (const id of keyOnly) expect(g).toContain(id); // BR-39
      expect(g).toMatch(/never shown again/i); // BR-41
      expect(g).toMatch(/bill/i); // BR-42
    }
  });

  it('the sign-in file guide says how to make, show and paste the file', () => {
    for (const t of [
      'npm install -g @openai/codex', // BR-48
      `mkdir -p ~/.codex-agentdesk && CODEX_HOME=~/.codex-agentdesk codex -c 'cli_auth_credentials_store="file"' login`,
      '$env:CODEX_HOME',
      '--device-auth',
      'device code',
      '~/.codex-agentdesk/auth.json', // BR-49
      '%USERPROFILE%\\.codex-agentdesk\\auth.json',
      'CODEX_HOME=~/.codex-agentdesk codex login status', // BR-50
      'refresh_token', // BR-51
    ]) {
      expect(file).toContain(t);
    }
    expect(file).toMatch(/runs fail at start/i); // BR-39
    expect(file).toMatch(/cat ~\/\.codex-agentdesk\/auth\.json/);
    expect(file).toMatch(/do not (use or )?copy|anywhere else/i); // BR-52
    expect(file).not.toMatch(/config\.toml|codex logout/); // BR-50
  });

  it('each guide has only its own credential setup', () => {
    expect(key).toContain('platform.openai.com/api-keys'); // BR-58
    expect(key).not.toMatch(/auth\.json|CODEX_HOME/); // BR-46
    expect(file).not.toContain('platform.openai.com/api-keys');
  });
});
