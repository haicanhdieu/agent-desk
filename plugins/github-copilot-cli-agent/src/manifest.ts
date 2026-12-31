import { readFileSync } from 'node:fs';
import type { AgentManifest } from '@agentdesk/plugin-sdk';
import { CONTRACT_VERSION } from '@agentdesk/plugin-sdk';
import { BUILTIN_MODELS } from './models';

const guide = (file: string): string => readFileSync(new URL(`../docs/user-guides/${file}`, import.meta.url), 'utf8');

const SAVED = 'It is saved write-only and never shown again.';

export const manifest: AgentManifest = {
  id: 'github-copilot-cli',
  contractVersion: CONTRACT_VERSION,
  displayName: 'GitHub Copilot CLI',
  logo: 'github-copilot-cli',
  capabilities: {
    label: 'GitHub Copilot CLI',
    credentialTypes: [
      {
        type: 'oauth_token',
        label: 'GitHub token',
        valueLabel: 'GitHub token',
        help: `Paste a fine-grained personal access token with the Copilot Requests permission. Runs use that person's Copilot plan. ${SAVED}`,
        guide: guide('connect-github-copilot-cli-token.md'),
      },
      {
        type: 'api_key',
        label: 'API endpoint and key',
        valueLabel: 'API key',
        help: `The key of your own model provider. No GitHub account is needed for the model. Billed by that provider. ${SAVED}`,
        guide: guide('connect-github-copilot-cli-api-key.md'),
      },
    ],
    baseUrl: {
      help: 'Must be an OpenAI-compatible chat-completions endpoint on public https. The model must support tool calling and streaming.',
      requiredFor: ['api_key'],
    },
    modelHelp: 'Rules that don’t name a model use this one.',
    supportsMaxTurns: false,
    credentialOptional: false,
    modelOptional: true,
    builtinModels: [...BUILTIN_MODELS],
    effortLevels: [],
  },
  secretShapes: [],
  skillFolder: '.agents/skills',
  reservedEnvPrefixes: ['COPILOT_', 'GITHUB_COPILOT_'],
  // The marks the pinned CLI drew (test/fixtures/spike.json), with tool calls on the page, not in boxes.
  transcript: {
    userMark: '❯',
    agentMark: '',
    toolMark: '●',
    resultMark: '',
    toolLabel: 'words',
    layout: 'lines',
  },
};
