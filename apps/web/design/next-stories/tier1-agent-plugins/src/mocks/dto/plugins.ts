import { AgentPluginDto, PluginSettingDto } from '@agentdesk/contracts';
import { orgPluginRows, platformPluginRows } from '@/mocks/pluginFixtures';

// The plugin management data as the API lists it: the story fixtures (pluginFixtures.ts) in the contract shape, and
// the agent plugins' manifest capability data the pickers and agent forms read.

/** The platform view: every installed agent and connector plugin and whether it is on. */
export const platformPluginDtos: PluginSettingDto[] = platformPluginRows.map((row) => PluginSettingDto.parse(row));

/** The organization view of the Acme-like org: only what the platform allows; OpenCode and Jira are switched off by it. */
export const orgPluginDtos: PluginSettingDto[] = orgPluginRows.map((row) => PluginSettingDto.parse(row));

const API_KEY_HELP = 'Billed per token. Usage cost shows on each run.';

/** A short sample guide, distinct per credential choice. */
const sampleGuide = (subject: string): string => `## ${subject} sample guide\n\nSample steps for ${subject}.\n`;

const claude = AgentPluginDto.parse({
  id: 'claude',
  displayName: 'Claude',
  logo: 'claude',
  capabilities: {
    label: 'Claude Code',
    credentialTypes: [
      {
        type: 'oauth_token',
        guide: sampleGuide('Claude Code subscription token'),
        label: 'Subscription token',
        valueLabel: 'Subscription token',
        help: 'Paste the token from your Claude subscription. It is saved write-only and never shown again.',
        runsRefused: false,
      },
      {
        type: 'api_key',
        guide: sampleGuide('Claude Code API key'),
        label: 'API key',
        valueLabel: 'API key',
        help: API_KEY_HELP,
        runsRefused: false,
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
  skillFolder: '.claude/skills',
  transcript: {
    userMark: '❯',
    agentMark: '●',
    toolMark: '●',
    resultMark: '⎿',
    toolLabel: 'call',
    layout: 'lines',
    oldTaggedText: true,
  },
  reservedEnvPrefixes: ['ANTHROPIC_', 'CLAUDE_'],
  agentPlugins: { settingsPath: '.claude/settings.json' },
});

const codex = AgentPluginDto.parse({
  id: 'codex',
  displayName: 'Codex',
  logo: 'codex',
  capabilities: {
    label: 'OpenAI Codex',
    credentialTypes: [
      {
        type: 'auth_json',
        guide: sampleGuide('Codex sign-in file'),
        label: 'Sign-in file (auth.json)',
        valueLabel: 'auth.json contents',
        help: 'Paste the contents of the auth.json file Codex CLI writes when you sign in. It is saved write-only and never shown again.',
        runsRefused: false,
      },
      {
        type: 'api_key',
        guide: sampleGuide('Codex API key'),
        label: 'API key',
        valueLabel: 'API key',
        help: API_KEY_HELP,
        runsRefused: false,
      },
    ],
    baseUrl: null,
    modelHelp: 'Rules that don’t name a model use this one.',
    supportsMaxTurns: false,
    credentialOptional: false,
    modelOptional: false,
    builtinModels: [
      { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
      { id: 'gpt-6-sol', label: 'GPT-6 Sol' },
      { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
      { id: 'gpt-5.5', label: 'GPT-5.5 (API key only)' },
    ],
    effortLevels: ['low', 'medium', 'high', 'xhigh'],
  },
  skillFolder: '.agents/skills',
  transcript: {
    userMark: '›',
    agentMark: '•',
    toolMark: '',
    resultMark: '',
    toolLabel: 'words',
    layout: 'lines',
  },
  reservedEnvPrefixes: ['CODEX_'],
});

const opencode = AgentPluginDto.parse({
  id: 'opencode',
  displayName: 'OpenCode',
  logo: 'opencode',
  capabilities: {
    label: 'OpenCode',
    credentialTypes: [
      {
        type: 'auth_json',
        guide: sampleGuide('OpenCode sign-in file'),
        label: 'Credentials file',
        valueLabel: 'Credentials file',
        help: 'Paste the file from `opencode auth export <provider>`, for example `opencode auth export anthropic`. Runs take a ChatGPT sign-in (openai) and API keys for OpenAI, Anthropic and OpenRouter. It contains secrets: it is stored write-only and never shown again.',
        runsRefused: false,
      },
      {
        type: 'api_key',
        guide: sampleGuide('OpenCode API key'),
        label: 'API endpoint and key',
        valueLabel: 'API key',
        help: API_KEY_HELP,
        runsRefused: false,
      },
    ],
    noCredentialGuide: sampleGuide('OpenCode no sign-in'),
    baseUrl: {
      help: 'Must be an OpenAI-compatible chat-completions endpoint on public https. localhost and endpoints that only offer /v1/responses are not supported.',
      requiredFor: ['api_key'],
    },
    modelHelp: "Use provider/model, for example anthropic/claude-sonnet-4-5. Leave it empty to use OpenCode's default.",
    supportsMaxTurns: false,
    credentialOptional: true,
    modelOptional: true,
    builtinModels: [
      { id: 'opencode/big-pickle', label: 'Big Pickle (free)' },
      { id: 'opencode/deepseek-v4.1-flash-free', label: 'DeepSeek V4.1 Flash (free)' },
      { id: 'opencode/qwen4-max-free', label: 'Qwen4 Max (free)' },
      { id: 'opencode/nemotron-3.5-super-vl-free', label: 'Nemotron 3.5 Super VL (free)' },
    ],
    effortLevels: [],
  },
  skillFolder: '.opencode/skills',
  transcript: {
    userMark: '',
    agentMark: '',
    toolMark: '',
    resultMark: '',
    toolLabel: 'words',
    layout: 'panels',
  },
  reservedEnvPrefixes: ['OPENCODE_'],
  terminal: { themeRemap: '232' },
});

/** Every installed agent plugin's capability data; a picker lists the ones the plugin settings leave on. */
export const agentPluginDtos: AgentPluginDto[] = [claude, codex, opencode];
