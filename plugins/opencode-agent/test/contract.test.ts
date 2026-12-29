import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { guideProblems, runAgentContractSuite, runAgentRunnerContractSuite } from '@agentdesk/plugin-sdk/testkit';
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

describe('opencode credential guides', () => {
  it('names the project setup step next to the Connections form', () => {
    for (const g of [file, endpoint, free]) {
      expect(g).toContain('**Add your agent**');
      expect(g).toContain('**Credential type**');
    }
  });

  it('says project setup has no name or account label field', () => {
    for (const g of [file, endpoint, free])
      expect(g).toContain('There is no **Name** or **Account label** field there.');
  });

  const capabilities = opencodeAgent.manifest.capabilities;
  const typeOf = (type: string) => capabilities.credentialTypes.find((t) => t.type === type);
  const file = typeOf('auth_json')?.guide ?? '';
  const endpoint = typeOf('api_key')?.guide ?? '';
  const free = capabilities.noCredentialGuide ?? '';

  it('each choice has a safe guide of its own', () => {
    for (const g of [file, endpoint, free]) expect(guideProblems(g)).toEqual([]);
    expect(new Set([file, endpoint, free]).size).toBe(3);
  });

  it('each guide has its own steps for every value the form asks for', () => {
    for (const t of capabilities.credentialTypes) {
      expect(t.guide).toContain(`- **${t.valueLabel ?? t.label}**`);
    }
    // The form labels the address of an agent that requires one "API endpoint".
    expect(endpoint).toContain('- **API endpoint**');
  });

  it('every guide says how its choice is billed, and a credential is never shown again', () => {
    for (const g of [file, endpoint]) expect(g).toMatch(/never shown again/i); // BR-41
    for (const g of [file, endpoint, free]) expect(g).toMatch(/bill|free/i); // BR-42
  });

  it('the credentials file guide says how to install, sign in and export', () => {
    for (const t of [
      'curl -fsSL https://opencode.ai/v2/install | bash', // BR-53
      'npm install -g @opencode/cli',
      'zip',
      '`opencode-ai`',
      'XDG_DATA_HOME=~/.opencode-agentdesk', // BR-54
      '$env:XDG_DATA_HOME',
      'opencode auth login --standalone openai',
      'opencode auth login --standalone anthropic --method key',
      'opencode auth login --standalone openrouter --method key',
      'Codex browser (legacy)',
      'Codex device code (legacy)',
      'Sign in with ChatGPT',
      'XDG_DATA_HOME=~/.opencode-agentdesk opencode auth export --standalone openai > credentials.json', // BR-55
      'XDG_DATA_HOME=~/.opencode-agentdesk opencode auth list --standalone', // BR-56
      '`[]`',
      'auth.json',
      'OpenAI', // BR-40
      'Anthropic',
      'OpenRouter',
      'ChatGPT',
      'platform.openai.com/api-keys', // BR-58
    ]) {
      expect(file).toContain(t);
    }
    for (const t of [/one active/i, /delete/i, /unknown command/i, /anywhere else/i]) expect(file).toMatch(t); // BR-52
  });

  it('deleting the exported file is a numbered step of its own, before the project setup paragraph', () => {
    expect(file).toMatch(/\n3\. Paste[^\n]*\n4\. Delete the file[^\n]*project setup[^\n]*\n\nDuring project setup/);
  });

  it('the endpoint guide says what the endpoint must be and who gives the values', () => {
    for (const t of ['OpenAI-compatible', 'chat completions', '`https`', 'operator', 'model id']) {
      expect(endpoint).toContain(t); // BR-40, BR-58
    }
  });

  it('the no sign-in guide says to select a choice to see its guide', () => {
    expect(free).toMatch(/without signing in/i); // BR-45
    expect(free).toMatch(/(select|pick)[^\n]*(choice|type)[^\n]*guide/i);
  });

  it('each guide has only its own credential setup', () => {
    expect(file).not.toContain('chat completions'); // BR-46
    for (const g of [endpoint, free]) expect(g).not.toContain('auth export');
  });
});
