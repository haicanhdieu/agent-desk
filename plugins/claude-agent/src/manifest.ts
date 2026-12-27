import { CONTRACT_VERSION, type AgentManifest } from '@agentdesk/plugin-sdk';

export const claudeManifest: AgentManifest = {
  id: 'claude',
  contractVersion: CONTRACT_VERSION,
  displayName: 'Claude Code',
  logo: 'claude',
  capabilities: {
    label: 'Claude Code',
    credentialTypes: [
      {
        type: 'oauth_token',
        label: 'Subscription token',
        valueLabel: 'Subscription token',
        help: 'Paste the token from your Claude subscription. It is saved write-only and never shown again.',
      },
      {
        type: 'api_key',
        label: 'API key',
        valueLabel: 'API key',
        help: 'Billed per token. Usage cost shows on each run.',
      },
    ],
    baseUrl: {
      help: 'Optional. Leave empty for Anthropic’s default. Runs get it as ANTHROPIC_BASE_URL. Public https addresses only. Changing it needs the credential again.',
      requiredFor: [],
    },
    modelHelp: 'Sent to Claude Code exactly as typed. Rules that don’t name a model use this one.',
    supportsMaxTurns: true,
    credentialOptional: false,
    modelOptional: false,
    builtinModels: [
      { id: 'opus', label: 'opus' },
      { id: 'sonnet', label: 'sonnet' },
      { id: 'haiku', label: 'haiku' },
    ],
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  pricing: { provider: 'anthropic' },
  secretShapes: ['sk-ant-[A-Za-z0-9_-]{10,}'],
  skillFolder: '.claude/skills',
  reservedEnvPrefixes: ['ANTHROPIC_', 'CLAUDE_'],
  transcript: {
    userMark: '❯',
    agentMark: '●',
    toolMark: '●',
    resultMark: '⎿',
    toolLabel: 'call',
    layout: 'lines',
    oldTaggedText: true,
  },
  agentPlugins: { settingsPath: '.claude/settings.json' },
};
