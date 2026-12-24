import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runAgentContractSuite, runAgentRunnerContractSuite } from '@agentdesk/plugin-sdk/testkit';
import { AgentRunnerSpec } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { opencodeAgent } from '../src';

const runnerDir = join(import.meta.dirname, '..', 'runner');

runAgentContractSuite(opencodeAgent, {
  transport: [
    {
      method: 'GET',
      url: 'https://llm.example.com/v1/models',
      status: 200,
      body: { data: [{ id: 'org/model-a' }, { id: 'model-b' }] },
    },
  ],
  credential: { type: 'api_key', value: 'sk-secret-key-123' },
  baseUrl: 'https://llm.example.com/v1',
});

runAgentRunnerContractSuite({ runnerDir });

describe('opencode runner pin', () => {
  it('runner.json installs the version the spike recorded', () => {
    const spec = AgentRunnerSpec.parse(JSON.parse(readFileSync(join(runnerDir, 'runner.json'), 'utf8')));
    const spike = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'spike.json'), 'utf8')) as {
      pin: { package: string; version: string };
    };
    expect(spec.install.package).toBe(spike.pin.package);
    expect(spec.install.version).toBe(spike.pin.version);
    expect(spec.install.version).toBe('2.6.7');
  });
});

describe('managed-config.todo', () => {
  it('turns the experimental todo list on so the run reports its tasks', () => {
    const config = JSON.parse(readFileSync(join(runnerDir, 'managed-config.json'), 'utf8')) as {
      experimental?: { todo?: unknown };
    };
    expect(config.experimental?.todo).toBe(true);
  });
});

describe('opencode credentials file', () => {
  // The gate runs a file naming two providers through the broker (gate/spec.ts, case auth_json).
  it('is a sign-in file the broker is verified to serve', () => {
    const authJson = opencodeAgent.manifest.capabilities.credentialTypes.find((c) => c.type === 'auth_json');
    expect(authJson).toMatchObject({ signInFile: true, brokerVerified: true });
  });
});

describe('opencode credentials file shapes', () => {
  // `opencode auth export` prints a list of logins: the plugin declares that, so the API needs no provider name.
  it('declares that the sign-in file may be a list', () => {
    const authJson = opencodeAgent.manifest.capabilities.credentialTypes.find((c) => c.type === 'auth_json');
    expect(authJson?.acceptsList).toBe(true);
  });
  it('declares that a file no run can use is refused on save', () => {
    const authJson = opencodeAgent.manifest.capabilities.credentialTypes.find((c) => c.type === 'auth_json');
    // The API cannot name providers or limits itself: the plugin's sentence does.
    expect(authJson?.checkedOnSave).toMatch(/OpenAI, Anthropic or OpenRouter.*16 KiB/);
  });
});
