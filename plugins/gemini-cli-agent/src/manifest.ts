import { readFileSync } from 'node:fs';
import type { AgentManifest } from '@agentdesk/plugin-sdk';
import { CONTRACT_VERSION } from '@agentdesk/plugin-sdk';
import { BUILTIN_MODELS } from './models';

const guide = (file: string): string => readFileSync(new URL(`../docs/user-guides/${file}`, import.meta.url), 'utf8');

const SAVED = 'It is saved write-only and never shown again.';

export const manifest: AgentManifest = {
  id: 'gemini-cli',
  contractVersion: CONTRACT_VERSION,
  displayName: 'Gemini CLI',
  logo: 'gemini-cli',
  capabilities: {
    label: 'Gemini CLI',
    credentialTypes: [
      {
        type: 'api_key',
        label: 'API key',
        valueLabel: 'API key',
        help: `Create a key in Google AI Studio. Billed by Google to the project that owns the key. ${SAVED}`,
        guide: guide('connect-gemini-cli-api-key.md'),
      },
      {
        type: 'oauth_token',
        label: 'Vertex AI',
        valueLabel: 'Google Cloud API key',
        help: `Paste a Google Cloud API key that can use Vertex AI. Billed to the Google Cloud project that owns the key. ${SAVED}`,
        guide: guide('connect-gemini-cli-vertex-ai.md'),
      },
      {
        type: 'auth_json',
        label: 'Sign-in file',
        valueLabel: 'oauth_creds.json contents',
        help: `Paste the oauth_creds.json file Gemini CLI writes when you sign in with Google. It works only with a Gemini Code Assist Standard or Enterprise licence. Also add GOOGLE_CLOUD_PROJECT as a project variable. ${SAVED}`,
        guide: guide('connect-gemini-cli-sign-in-file.md'),
        signInFile: true,
        // The broker gate runs a whole sign-in with it (gate/spec.ts, case auth_json).
        brokerVerified: true,
        checkedOnSave:
          'A run cannot use this file. Paste the whole oauth_creds.json file from a Google sign-in; it must include a refresh token.',
      },
    ],
    baseUrl: null,
    modelHelp: 'Rules that don’t name a model use this one.',
    supportsMaxTurns: false,
    credentialOptional: false,
    modelOptional: true,
    builtinModels: [...BUILTIN_MODELS],
    effortLevels: [],
  },
  // A Google API key, access token and refresh token.
  secretShapes: ['AIza[A-Za-z0-9_-]{35}', 'ya29\\.[A-Za-z0-9_.-]{20,}', '1//[A-Za-z0-9_-]{30,}'],
  skillFolder: '.agents/skills',
  reservedEnvPrefixes: ['GEMINI_', 'GOOGLE_GEMINI_', 'GOOGLE_GENAI_'],
  // The marks the pinned CLI drew (test/fixtures/spike.json), with tool calls in boxes.
  transcript: {
    userMark: '>',
    agentMark: '✦',
    toolMark: '✓',
    resultMark: '',
    toolLabel: 'words',
    layout: 'panels',
  },
};
