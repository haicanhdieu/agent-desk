import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { guideProblems, runAgentContractSuite } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { geminiCliAgent } from '../src';
import { BUILTIN_MODELS } from '../src/models';

const recorded: unknown = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'models-ok.json'), 'utf8'));

runAgentContractSuite(geminiCliAgent, {
  transport: [
    {
      method: 'GET',
      url: 'https://generativelanguage.googleapis.com/v1beta/models',
      status: 200,
      body: recorded,
    },
  ],
  credential: { type: 'api_key', value: 'fake-gemini-key-123' },
  baseUrl: null,
});

const manifest = geminiCliAgent.manifest;
const types = manifest.capabilities.credentialTypes;
const guideOf = (type: string) => types.find((t) => t.type === type)?.guide ?? '';
const SAVED = 'It is saved write-only and never shown again.';

describe('gemini manifest', () => {
  it('offers the three sign-in choices in order, with their value labels', () => {
    expect(types.map((t) => [t.type, t.label, t.valueLabel ?? t.label])).toEqual([
      ['api_key', 'API key', 'API key'],
      ['oauth_token', 'Vertex AI', 'Google Cloud API key'],
      ['auth_json', 'Sign-in file', 'oauth_creds.json contents'],
    ]);
  });

  it('is Gemini CLI, with no effort, no address, an optional model and a needed credential', () => {
    expect(manifest.id).toBe('gemini-cli');
    expect(manifest.logo).toBe('gemini-cli');
    expect(manifest.displayName).toBe('Gemini CLI');
    expect(manifest.displayName).toBe(manifest.capabilities.label);
    expect(manifest.capabilities).toMatchObject({
      effortLevels: [],
      modelOptional: true,
      credentialOptional: false,
      baseUrl: null,
      supportsMaxTurns: false,
      modelHelp: 'Rules that don’t name a model use this one.',
    });
    expect(manifest.capabilities.builtinModels).toEqual(BUILTIN_MODELS);
    expect(manifest.skillFolder).toBe('.agents/skills');
    expect(manifest.reservedEnvPrefixes).toEqual(['GEMINI_', 'GOOGLE_GEMINI_', 'GOOGLE_GENAI_']);
    expect(manifest).not.toHaveProperty('pricing');
  });

  it('draws the transcript with the marks the pinned CLI showed', () => {
    const spike = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'spike.json'), 'utf8')) as {
      transcript: { screenMarks: Record<string, string> };
    };
    expect(manifest.transcript).toEqual({
      ...spike.transcript.screenMarks,
      resultMark: '',
      toolLabel: 'words',
      layout: 'panels',
    });
  });

  it('refuses an unusable sign-in file on save, and is not broker verified yet', () => {
    const file = types.find((t) => t.type === 'auth_json');
    expect(file).toMatchObject({
      signInFile: true,
      checkedOnSave:
        'A run cannot use this file. Paste the whole oauth_creds.json file from a Google sign-in; it must include a refresh token.',
    });
    expect(file).not.toHaveProperty('brokerVerified');
  });

  it('has the help texts of the spec', () => {
    expect(types.map((t) => t.help)).toEqual([
      `Create a key in Google AI Studio. Billed by Google to the project that owns the key. ${SAVED}`,
      `Paste a Google Cloud API key that can use Vertex AI. Billed to the Google Cloud project that owns the key. ${SAVED}`,
      `Paste the oauth_creds.json file Gemini CLI writes when you sign in with Google. It works only with a Gemini Code Assist Standard or Enterprise licence. Also add GOOGLE_CLOUD_PROJECT as a project variable. ${SAVED}`,
    ]);
  });
});

describe('gemini credential guides', () => {
  const all = () => ['api_key', 'oauth_token', 'auth_json'].map(guideOf);

  it('each type has a safe guide of its own', () => {
    for (const g of all()) expect(guideProblems(g)).toEqual([]);
    expect(new Set(all()).size).toBe(3);
  });

  it('each guide has its own steps for the value, the setup step, billing and the secret', () => {
    for (const t of types) {
      const g = t.guide ?? '';
      expect(g).toContain(`- **${t.valueLabel}**`);
      expect(g).toContain('**Add your agent**');
      expect(g).toContain('**Credential type**');
      expect(g).toMatch(/bill/i);
      expect(g).toMatch(/never shown again/i);
    }
  });

  it('every guide warns that a run can stay showing as working', () => {
    for (const g of all()) {
      expect(g).toMatch(
        /used-up quota, an overloaded service or a wrong model name can leave a run showing as working/,
      );
      expect(g).toMatch(/check the run's terminal/i);
      expect(g).toMatch(/repository's own commands see the run's values/);
    }
    expect(guideOf('auth_json')).toContain('sign-in withdrawn during a run');
  });

  it('the key guides name the project variable that clashes', () => {
    expect(guideOf('api_key')).toMatch(/project variable has the same name.*`GEMINI_API_KEY`/);
    expect(guideOf('oauth_token')).toMatch(/project variable has the same name.*`GOOGLE_API_KEY`/);
  });

  it('the sign-in file guide says which licences work and which project variable to set', () => {
    const g = guideOf('auth_json');
    expect(g).toMatch(/Code Assist Standard or Enterprise/);
    expect(g).toMatch(/free, AI Pro and AI Ultra accounts do not work/);
    expect(g).toContain('`GOOGLE_CLOUD_PROJECT` as a project variable');
    expect(g).toContain('~/.gemini/oauth_creds.json');
    expect(g).toContain('refresh_token');
  });

  it('the Vertex AI guide says the key needs no project ID or region', () => {
    expect(guideOf('oauth_token')).toContain('neither a project ID nor a region');
  });
});
