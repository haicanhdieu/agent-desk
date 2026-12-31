import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { guideProblems, runAgentContractSuite } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { githubCopilotCliAgent } from '../src';
import { BUILTIN_MODELS } from '../src/models';

const json = (path: string): unknown => JSON.parse(readFileSync(join(import.meta.dirname, path), 'utf8'));
const ADDRESS = 'https://models.example.com/v1';

runAgentContractSuite(githubCopilotCliAgent, {
  transport: [{ method: 'GET', url: `${ADDRESS}/models`, status: 200, body: json('fixtures/models-ok.json') }],
  credential: { type: 'api_key', value: 'sk-fake-copilot-key-123' },
  baseUrl: ADDRESS,
});

const manifest = githubCopilotCliAgent.manifest;
const types = manifest.capabilities.credentialTypes;
const guideOf = (type: string) => types.find((t) => t.type === type)?.guide ?? '';
const SAVED = 'It is saved write-only and never shown again.';

describe('copilot manifest', () => {
  it('offers the two sign-in choices in order, with their value labels', () => {
    expect(types.map((t) => [t.type, t.label, t.valueLabel ?? t.label])).toEqual([
      ['oauth_token', 'GitHub token', 'GitHub token'],
      ['api_key', 'API endpoint and key', 'API key'],
    ]);
  });

  it('is GitHub Copilot CLI, with an address for the own provider, no effort and no price', () => {
    expect(manifest.id).toBe('github-copilot-cli');
    expect(manifest.logo).toBe('github-copilot-cli');
    expect(manifest.displayName).toBe('GitHub Copilot CLI');
    expect(manifest.displayName).toBe(manifest.capabilities.label);
    expect(manifest.capabilities.baseUrl?.requiredFor).toEqual(['api_key']);
    expect(manifest.capabilities).toMatchObject({
      effortLevels: [],
      modelOptional: true,
      credentialOptional: false,
      supportsMaxTurns: false,
    });
    expect(manifest.capabilities.builtinModels).toEqual(BUILTIN_MODELS);
    expect(manifest.skillFolder).toBe('.agents/skills');
    expect(manifest.reservedEnvPrefixes).toEqual(['COPILOT_', 'GITHUB_COPILOT_']);
    expect(manifest).not.toHaveProperty('pricing');
  });

  it('has the help texts of the spec', () => {
    expect(types.map((t) => t.help)).toEqual([
      `Paste a fine-grained personal access token with the Copilot Requests permission. Runs use that person's Copilot plan. ${SAVED}`,
      `The key of your own model provider. No GitHub account is needed for the model. Billed by that provider. ${SAVED}`,
    ]);
    expect(manifest.capabilities.modelHelp).toBe('Rules that don’t name a model use this one.');
    expect(manifest.capabilities.baseUrl?.help).toBe(
      'Must be an OpenAI-compatible chat-completions endpoint on public https. The model must support tool calling and streaming.',
    );
  });

  it('draws the transcript with the marks the pinned CLI showed', () => {
    const spike = json('fixtures/spike.json') as { transcript: { screenMarks: Record<string, string> } };
    expect(manifest.transcript).toEqual({
      ...spike.transcript.screenMarks,
      resultMark: '',
      toolLabel: 'words',
      layout: 'lines',
    });
  });
});

describe('copilot credential guides', () => {
  const all = () => ['oauth_token', 'api_key'].map(guideOf);

  it('each type has a safe guide of its own', () => {
    for (const g of all()) expect(guideProblems(g)).toEqual([]);
    expect(new Set(all()).size).toBe(2);
  });

  it('each guide has its own steps for the value, the setup step, billing and the secret', () => {
    for (const t of types) {
      const g = t.guide ?? '';
      expect(g).toContain(`- **${t.valueLabel}**`);
      expect(g).toContain('**Add your agent**');
      expect(g).toContain('**Credential type**');
      expect(g).toMatch(/bill|plan/i);
      expect(g).toMatch(/never shown again/i);
      expect(g).toMatch(/repository's own commands see the run's values/);
    }
  });

  it('the token guide says whose plan it is, which tokens fail and that session sync stays off', () => {
    const g = guideOf('oauth_token');
    expect(g).toContain('Copilot Requests');
    expect(g).toContain('https://github.com/settings/personal-access-tokens/new');
    expect(g).toContain('The token belongs to one person');
    expect(g).toContain("all the project's runs use that person's Copilot plan");
    expect(g).toContain('Classic tokens, which start with `ghp_`, do not work.');
    expect(g).toContain("separate from the project's GitHub connection");
    expect(g).toContain('turns session sync off');
    expect(g).toContain("a copy already uploaded stays in the token owner's account");
    expect(g).toMatch(/project variable has the same name.*`COPILOT_GITHUB_TOKEN`/);
  });

  it('the endpoint guide says what the endpoint must be and which variable clashes', () => {
    const g = guideOf('api_key');
    expect(g).toContain('OpenAI-compatible **chat completions** endpoint on public `https`');
    expect(g).toContain('tool calling and streaming');
    expect(g).toContain('All three are required.');
    expect(g).toContain('Azure, Anthropic, Google and Responses API provider types are not supported');
    expect(g).toContain('No GitHub account is needed for the model');
    expect(g).toMatch(/provider bills the use/);
    expect(g).toMatch(/project variable has the same name.*`COPILOT_PROVIDER_API_KEY`/);
  });
});
