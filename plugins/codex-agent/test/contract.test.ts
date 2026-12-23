import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runAgentContractSuite, runAgentRunnerContractSuite } from '@agentdesk/plugin-sdk/testkit';
import { AgentRunnerSpec } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { codexAgent } from '../src';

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
