import { describe, expect, it } from 'vitest';
import { AgentPluginDto, skillFolders, skillLinkFolder, skillLinkFolders } from './index';

const VENDOR_FOLDERS = { vendor: '.vendor/skills', other: '.other/skills' } as const;

describe('skill folders come from the passed list', () => {
  it('skillLinkFolder reads the folder of a kind in the passed list, with no claude literal', () => {
    expect(skillLinkFolder('vendor', VENDOR_FOLDERS)).toBe('.vendor/skills');
  });

  it('skillLinkFolder falls back to the generic folder for a kind not in the passed list', () => {
    expect(skillLinkFolder('claude', VENDOR_FOLDERS)).toBe('.agents/skills');
  });

  it('skillFolders searches the store, then the kind folder, for a kind in the passed list', () => {
    expect(skillFolders('vendor', VENDOR_FOLDERS)).toEqual(['.agent/skills', '.vendor/skills', '.agents/skills']);
  });

  it('skillLinkFolders dedupes the folders of the passed list', () => {
    expect(skillLinkFolders(['vendor', 'other', 'vendor'], VENDOR_FOLDERS)).toEqual([
      '.vendor/skills',
      '.other/skills',
    ]);
  });
});

describe('AgentPluginDto manifest fields', () => {
  const base = {
    id: 'vendor',
    displayName: 'Vendor',
    logo: 'vendor',
    capabilities: {
      label: 'Vendor',
      credentialTypes: [],
      baseUrl: null,
      modelHelp: '',
      supportsMaxTurns: false,
      credentialOptional: true,
      modelOptional: true,
      builtinModels: [],
      effortLevels: [],
    },
  };

  it('parses skillFolder, reservedEnvPrefixes, terminal and agentPlugins', () => {
    const dto = {
      ...base,
      skillFolder: '.vendor/skills',
      reservedEnvPrefixes: ['VENDOR_'],
      terminal: { themeRemap: 'dark' },
      agentPlugins: { settingsPath: '.vendor/settings.json' },
    };
    expect(AgentPluginDto.parse(dto)).toMatchObject(dto);
  });

  it('parses agentPlugins that declare only config files', () => {
    const agentPlugins = { configPaths: ['.vendor/config.toml'] };
    const dto = { ...base, skillFolder: '.vendor/skills', reservedEnvPrefixes: [], agentPlugins };
    expect(AgentPluginDto.parse(dto).agentPlugins).toStrictEqual(agentPlugins);
  });

  it('rejects an empty skillFolder and an empty reserved prefix', () => {
    expect(AgentPluginDto.safeParse({ ...base, skillFolder: '' }).success).toBe(false);
    expect(AgentPluginDto.safeParse({ ...base, reservedEnvPrefixes: [''] }).success).toBe(false);
  });
});
