import { AgentPluginDto, PluginSettingDto } from '@agentdesk/contracts';
import { orgPluginRows, platformPluginRows } from '../pluginFixtures';

// The plugin management data as the API lists it: the story fixtures (pluginFixtures.ts) in the contract shape, and
// the agent plugins' manifest capability data the pickers and agent forms read.

/** The platform view: every installed agent and connector plugin and whether it is on. */
export const platformPluginDtos: PluginSettingDto[] = platformPluginRows.map((row) => PluginSettingDto.parse(row));

/** The organization view of the Acme-like org: only what the platform allows; OpenCode and Jira are switched off by it. */
export const orgPluginDtos: PluginSettingDto[] = orgPluginRows.map((row) => PluginSettingDto.parse(row));

const API_KEY_HELP = 'Create the key in your provider console. It is saved write-only and never shown again.';

const claude = AgentPluginDto.parse({
  id: 'claude',
  displayName: 'Claude',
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
      { type: 'api_key', label: 'API key', valueLabel: 'API key', help: API_KEY_HELP },
    ],
    baseUrl: { help: 'Optional. Leave empty for the default address.', requiredFor: [] },
    modelHelp: 'Sent to Claude Code exactly as typed. Rules that do not name a model use this one.',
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
        label: 'Sign-in file (auth.json)',
        valueLabel: 'auth.json contents',
        help: 'Paste the contents of the auth.json file Codex CLI writes when you sign in.',
      },
      { type: 'api_key', label: 'API key', valueLabel: 'API key', help: API_KEY_HELP },
    ],
    baseUrl: null,
    modelHelp: 'Rules that do not name a model use this one.',
    supportsMaxTurns: false,
    credentialOptional: false,
    modelOptional: false,
    builtinModels: [{ id: 'gpt-6-sol', label: 'GPT-6 Sol' }],
    effortLevels: ['low', 'medium', 'high', 'xhigh'],
  },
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
        label: 'Credentials file',
        valueLabel: 'Credentials file',
        help: 'Paste the file from `opencode auth export <provider>`. It is stored write-only and never shown again.',
      },
      { type: 'api_key', label: 'API endpoint and key', valueLabel: 'API key', help: API_KEY_HELP },
    ],
    baseUrl: { help: 'The address of the model API.', requiredFor: ['api_key'] },
    modelHelp: 'The model id, for example anthropic/claude-sonnet.',
    supportsMaxTurns: false,
    credentialOptional: false,
    modelOptional: true,
    builtinModels: [],
    effortLevels: [],
  },
});

/** Every installed agent plugin's capability data; a picker lists the ones the plugin settings leave on. */
export const agentPluginDtos: AgentPluginDto[] = [claude, codex, opencode];
