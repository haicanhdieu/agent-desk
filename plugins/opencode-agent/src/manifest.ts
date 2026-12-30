import { readFileSync } from 'node:fs';
import type { AgentManifest } from '@agentdesk/plugin-sdk';
import { CONTRACT_VERSION } from '@agentdesk/plugin-sdk';

const guide = (file: string): string => readFileSync(new URL(`../docs/user-guides/${file}`, import.meta.url), 'utf8');

// Built-in names from the agent spike; each is provider-prefixed.
export const BUILTIN_MODELS = [
  { id: 'opencode/big-pickle', label: 'Big Pickle (free)' },
  { id: 'opencode/deepseek-v4.1-flash-free', label: 'DeepSeek V4.1 Flash (free)' },
  { id: 'opencode/qwen4-max-free', label: 'Qwen4 Max (free)' },
  { id: 'opencode/nemotron-3.5-super-vl-free', label: 'Nemotron 3.5 Super VL (free)' },
];

export const manifest: AgentManifest = {
  id: 'opencode',
  contractVersion: CONTRACT_VERSION,
  displayName: 'OpenCode',
  logo: 'opencode',
  capabilities: {
    label: 'OpenCode',
    credentialTypes: [
      {
        type: 'auth_json',
        label: 'Credentials file',
        valueLabel: 'Credentials file',
        guide: guide('connect-opencode-credentials-file.md'),
        help: 'Paste the file from `opencode auth export <provider>`, for example `opencode auth export anthropic`. Runs take a ChatGPT sign-in (openai) and API keys for OpenAI, Anthropic and OpenRouter. It contains secrets: it is stored write-only and never shown again.',
        signInFile: true,
        brokerVerified: true,
        acceptsList: true,
        checkedOnSave:
          'A run cannot use this file. Paste a list of logins from `opencode auth export <provider>` with at least one active ' +
          'login, at most one active per provider. Each active login must be a ChatGPT sign-in (openai) or an API key for ' +
          'OpenAI, Anthropic or OpenRouter, and together they must be at most 16 KiB.',
      },
      {
        type: 'api_key',
        label: 'API endpoint and key',
        valueLabel: 'API key',
        guide: guide('connect-opencode-api-key.md'),
        help: 'Billed per token. Usage cost shows on each run.',
      },
    ],
    baseUrl: {
      help: 'Must be an OpenAI-compatible chat-completions endpoint on public https. localhost and endpoints that only offer /v1/responses are not supported.',
      requiredFor: ['api_key'],
    },
    modelHelp: "Use provider/model, for example anthropic/claude-sonnet-4-5. Leave it empty to use OpenCode's default.",
    supportsMaxTurns: false,
    credentialOptional: true,
    noCredentialGuide: guide('connect-opencode-free.md'),
    modelOptional: true,
    builtinModels: BUILTIN_MODELS,
    effortLevels: [],
  },
  secretShapes: [],
  skillFolder: '.opencode/skills',
  reservedEnvPrefixes: ['OPENCODE_'],
  // The files runner/plugins.sh reads.
  agentPlugins: {
    configPaths: ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc'],
  },
  // The runner's transcript adapter puts the CLI's own mark in each tool label (`$`, `← Edit`), so there is none here.
  transcript: {
    userMark: '',
    agentMark: '',
    toolMark: '',
    resultMark: '',
    toolLabel: 'words',
    layout: 'panels',
  },
  terminal: { themeRemap: '232' },
};
