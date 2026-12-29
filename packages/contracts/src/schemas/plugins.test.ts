import { describe, expect, it } from 'vitest';
import {
  AgentPluginDto,
  AvailablePluginsDto,
  FailureCode,
  OrgPluginSettingDto,
  PLUGIN_UNAVAILABLE_PROBLEM_TYPE,
  PluginKind,
  PluginSettingDto,
  UpdatePluginSettingRequest,
  flattenRoutes,
  routes,
} from '../index';

const setting = {
  id: 'claude',
  kinds: ['agent'],
  displayName: 'Claude Code',
  logo: 'claude',
  enabled: true,
  explicit: false,
};

const agentPlugin = {
  id: 'claude',
  displayName: 'Claude Code',
  logo: 'claude',
  capabilities: {
    label: 'Claude Code',
    credentialTypes: [
      { type: 'api_key', label: 'API key', valueLabel: 'API key', help: 'Billed per token.', runsRefused: false },
    ],
    baseUrl: { help: 'Optional.', requiredFor: [] },
    modelHelp: 'Sent as typed.',
    supportsMaxTurns: true,
    credentialOptional: false,
    modelOptional: false,
    builtinModels: [{ id: 'opus', label: 'opus' }],
    effortLevels: ['low', 'high'],
  },
  skillFolder: '.claude/skills',
  reservedEnvPrefixes: ['ANTHROPIC_', 'CLAUDE_'],
};

describe('plugin management schemas', () => {
  it('UpdatePluginSettingRequest takes a boolean enabled and nothing else', () => {
    expect(UpdatePluginSettingRequest.safeParse({ enabled: false }).success).toBe(true);
    expect(UpdatePluginSettingRequest.safeParse({ enabled: 'yes' }).success).toBe(false);
    expect(UpdatePluginSettingRequest.safeParse({}).success).toBe(false);
    expect(UpdatePluginSettingRequest.safeParse({ enabled: true, extra: 1 }).success).toBe(false);
  });

  it('PluginKind is agent, board or repo', () => {
    expect(PluginKind.options).toEqual(['agent', 'board', 'repo']);
    expect(PluginKind.safeParse('connector').success).toBe(false);
    expect(PluginKind.safeParse('login').success).toBe(false);
  });

  it('PluginSettingDto and OrgPluginSettingDto parse the setting shape and reject an unknown kind', () => {
    for (const dto of [PluginSettingDto, OrgPluginSettingDto]) {
      expect(dto.safeParse(setting).success).toBe(true);
      expect(dto.safeParse({ ...setting, kinds: ['repo', 'board'] }).success).toBe(true);
      expect(dto.safeParse({ ...setting, kinds: ['connector'] }).success).toBe(false);
      expect(dto.safeParse({ ...setting, kinds: [] }).success).toBe(false);
      expect(dto.safeParse({ ...setting, kinds: ['login'] }).success).toBe(false);
      expect(dto.safeParse({ ...setting, id: 'Bad Id' }).success).toBe(false);
      const { explicit: _explicit, ...rest } = setting;
      expect(dto.safeParse(rest).success).toBe(false);
    }
  });

  it('AgentPluginDto carries the manifest capability data and any provider id string', () => {
    expect(AgentPluginDto.safeParse(agentPlugin).success).toBe(true);
    expect(AgentPluginDto.safeParse({ ...agentPlugin, id: 'future-agent' }).success).toBe(true);
    expect(AgentPluginDto.safeParse({ ...agentPlugin, capabilities: { label: 'x' } }).success).toBe(false);
  });

  it('AgentPluginDto says of each credential type whether runs refuse it', () => {
    const [type] = agentPlugin.capabilities.credentialTypes;
    const withType = (t: unknown) => ({
      ...agentPlugin,
      capabilities: { ...agentPlugin.capabilities, credentialTypes: [t] },
    });
    const { runsRefused: _refused, ...without } = type!;
    expect(AgentPluginDto.safeParse(withType(without)).success).toBe(false);
    expect(AgentPluginDto.safeParse(withType({ ...type, runsRefused: 'no' })).success).toBe(false);
    expect(AgentPluginDto.safeParse(withType({ ...type, runsRefused: true })).success).toBe(true);
  });

  it('AgentPluginDto requires the skill folder and the reserved env prefixes', () => {
    const { skillFolder: _skillFolder, ...withoutFolder } = agentPlugin;
    const { reservedEnvPrefixes: _prefixes, ...withoutPrefixes } = agentPlugin;
    expect(AgentPluginDto.safeParse(withoutFolder).success).toBe(false);
    expect(AgentPluginDto.safeParse(withoutPrefixes).success).toBe(false);
    expect(AgentPluginDto.safeParse({ ...agentPlugin, skillFolder: '' }).success).toBe(false);
  });

  it('AvailablePluginsDto holds connectors and agents', () => {
    expect(AvailablePluginsDto.safeParse({ connectors: [], agents: [agentPlugin] }).success).toBe(true);
    expect(AvailablePluginsDto.safeParse({ connectors: [] }).success).toBe(false);
  });

  it('plugin_unavailable is the 409 problem type', () => {
    expect(PLUGIN_UNAVAILABLE_PROBLEM_TYPE).toBe('plugin_unavailable');
  });

  it('a run can fail with plugin_disabled', () => {
    expect(FailureCode.safeParse('plugin_disabled').success).toBe(true);
  });

  it('registers the plugin routes with their methods and paths', () => {
    const flat = flattenRoutes(routes);
    const want = {
      'platformPlugins.list': ['GET', '/api/platform/plugins'],
      'platformPlugins.update': ['PATCH', '/api/platform/plugins/:pluginId'],
      'orgPlugins.list': ['GET', '/api/orgs/:orgId/plugins'],
      'orgPlugins.update': ['PATCH', '/api/orgs/:orgId/plugins/:pluginId'],
      'orgPlugins.available': ['GET', '/api/orgs/:orgId/available-plugins'],
      'projectPlugins.list': ['GET', '/api/projects/:projectId/available-plugins'],
    } as const;
    for (const [key, [method, path]] of Object.entries(want)) {
      expect([flat[key]?.method, flat[key]?.path], key).toEqual([method, path]);
    }
    const keys = Object.values(flat).map((r) => `${r.method} ${r.path}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('AgentPluginDto guides', () => {
  it('keeps the guide of each credential type and the no credential guide', () => {
    const [type] = agentPlugin.capabilities.credentialTypes;
    const parsed = AgentPluginDto.parse({
      ...agentPlugin,
      capabilities: {
        ...agentPlugin.capabilities,
        credentialTypes: [{ ...type, guide: 'Type guide' }],
        noCredentialGuide: 'No credential guide',
      },
    });
    expect(parsed.capabilities.credentialTypes[0]?.guide).toBe('Type guide');
    expect(parsed.capabilities.noCredentialGuide).toBe('No credential guide');
  });
});
