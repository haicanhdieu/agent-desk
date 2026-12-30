import { readFileSync } from 'node:fs';
import type { AgentManifest } from '@agentdesk/plugin-sdk';
import { CONTRACT_VERSION } from '@agentdesk/plugin-sdk';

const guide = (file: string): string => readFileSync(new URL(`../docs/user-guides/${file}`, import.meta.url), 'utf8');

// Built-in names from the agent spike.
export const BUILTIN_MODELS = [
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
  { id: 'gpt-6-sol', label: 'GPT-6 Sol' },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
  { id: 'gpt-5.5', label: 'GPT-5.5 (API key only)' },
];

export const manifest: AgentManifest = {
  id: 'codex',
  contractVersion: CONTRACT_VERSION,
  displayName: 'OpenAI Codex',
  logo: 'codex',
  capabilities: {
    label: 'OpenAI Codex',
    credentialTypes: [
      {
        type: 'auth_json',
        label: 'Sign-in file (auth.json)',
        valueLabel: 'auth.json contents',
        help: 'Paste the contents of the auth.json file Codex CLI writes when you sign in. It is saved write-only and never shown again.',
        guide: guide('connect-codex-sign-in-file.md'),
        signInFile: true,
        brokerVerified: true,
      },
      {
        type: 'api_key',
        label: 'API key',
        valueLabel: 'API key',
        help: 'Billed per token. Usage cost shows on each run.',
        guide: guide('connect-codex-api-key.md'),
      },
    ],
    baseUrl: null,
    modelHelp: 'Rules that don’t name a model use this one.',
    supportsMaxTurns: false,
    credentialOptional: false,
    modelOptional: false,
    builtinModels: BUILTIN_MODELS,
    effortLevels: ['low', 'medium', 'high', 'xhigh'],
  },
  secretShapes: [],
  skillFolder: '.agents/skills',
  reservedEnvPrefixes: ['CODEX_'],
  // The file runner/plugins.sh reads.
  agentPlugins: { configPaths: ['.codex/config.toml'] },
  // The runner's transcript adapter puts the CLI's own mark in each tool label (`$`, `• Edited`), so there is none here.
  transcript: {
    userMark: '›',
    agentMark: '•',
    toolMark: '',
    resultMark: '',
    toolLabel: 'words',
    layout: 'lines',
  },
};
