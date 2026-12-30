import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineAgentPackage, type AgentManifest, type AgentPackage } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { createAgentRegistry } from '../../src/agents/registry';
import { BUILTIN_AGENT_PACKAGES } from '../../src/providers/builtin';
import { agentConfigFiles, agentPluginStores } from '../../src/plugins/select-plugins';

const base = BUILTIN_AGENT_PACKAGES[0];
if (base === undefined) throw new Error('no builtin agent package');

// The builtin manifest minus the optional hints, so a case sets only what it asserts on.
const {
  terminal: _terminal,
  agentPlugins: _agentPlugins,
  pluginConfigPaths: _pluginConfigPaths,
  ...bare
} = base.manifest;
const manifestOf = (over: Partial<AgentManifest>): AgentManifest => ({ ...bare, ...over });

const vendor = (id: string, over: Partial<AgentManifest>): AgentPackage =>
  defineAgentPackage({ manifest: manifestOf({ id, ...over }), create: base.create });

describe('agentPluginStores reads the manifest', () => {
  it('returns the settings file each manifest declares', () => {
    const stores = agentPluginStores([
      manifestOf({
        id: 'vendor-a',
        agentPlugins: { settingsPath: '.vendor/settings.json' },
      }),
    ]);
    expect(stores).toEqual([{ agentId: 'vendor-a', settingsPath: '.vendor/settings.json' }]);
  });

  it('leaves out an agent whose manifest declares no CLI plugins', () => {
    expect(agentPluginStores([manifestOf({ id: 'vendor-b' })])).toEqual([]);
  });

  it('leaves out an agent that declares only pluginConfigPaths, with no settings file to preview', () => {
    const pluginConfigPaths = ['.vendor/config.toml'];
    expect(agentPluginStores([manifestOf({ id: 'vendor-a', pluginConfigPaths })])).toEqual([]);
  });

  it('every builtin agent that declares CLI plugins is listed with its own settings path', () => {
    const manifests = BUILTIN_AGENT_PACKAGES.map((p) => p.manifest);
    const listed = agentPluginStores(manifests);
    const declared = manifests.flatMap((m) => (m.agentPlugins ? [m.id] : []));
    expect(listed.map((l) => l.agentId)).toEqual(declared);
  });
});

describe('agentConfigFiles reads the manifest', () => {
  it('returns the config files each manifest declares', () => {
    const pluginConfigPaths = ['vendor.json', '.vendor/config.toml'];
    const agentPlugins = { settingsPath: '.vendor/settings.json' };
    expect(agentConfigFiles([manifestOf({ id: 'vendor-a', agentPlugins, pluginConfigPaths })])).toEqual([
      { agentId: 'vendor-a', configPaths: pluginConfigPaths },
    ]);
  });

  it('takes the settings file of a manifest built before config files were declared', () => {
    const agentPlugins = { settingsPath: '.vendor/settings.json' };
    expect(agentConfigFiles([manifestOf({ id: 'vendor-a', agentPlugins })])).toEqual([
      { agentId: 'vendor-a', configPaths: ['.vendor/settings.json'] },
    ]);
  });

  it('gives no config files for an agent whose manifest declares no CLI plugins', () => {
    expect(agentConfigFiles([manifestOf({ id: 'vendor-b' })])).toEqual([]);
  });

  it('every builtin agent declares its own config files', () => {
    const listed = agentConfigFiles(BUILTIN_AGENT_PACKAGES.map((p) => p.manifest));
    expect(Object.fromEntries(listed.map((l) => [l.agentId, l.configPaths]))).toEqual({
      claude: ['.claude/settings.json'],
      codex: ['.codex/config.toml'],
      opencode: ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc'],
    });
  });
});

describe('the agent registry exposes the host-readable manifest fields', () => {
  const log = { warn: () => undefined };
  const registry = createAgentRegistry({
    enabled: ['vendor-a-agent', 'vendor-b-agent'],
    packages: [
      vendor('vendor-a', {
        skillFolder: '.a/skills',
        reservedEnvPrefixes: ['A_'],
        terminal: { themeRemap: '232' },
        agentPlugins: { settingsPath: '.a/settings.json' },
      }),
      vendor('vendor-b', { skillFolder: '.b/skills', reservedEnvPrefixes: ['B_', 'A_'] }),
    ],
    log,
  });

  it('gives skillFolder, reservedEnvPrefixes, terminal and agentPlugins per agent', () => {
    expect(registry.info('vendor-a')).toEqual({
      id: 'vendor-a',
      skillFolder: '.a/skills',
      reservedEnvPrefixes: ['A_'],
      terminal: { themeRemap: '232' },
      agentPlugins: { settingsPath: '.a/settings.json' },
    });
    expect(registry.info('vendor-b')?.terminal).toBeUndefined();
    expect(registry.info('missing')).toBeUndefined();
  });

  it('lists the distinct skill folders and reserved prefixes of the installed agents', () => {
    expect(registry.skillFolders()).toEqual(['.a/skills', '.b/skills']);
    expect(registry.reservedEnvPrefixes()).toEqual(['A_', 'B_']);
  });
});

describe('isolation guard', () => {
  const needle = ['images', 'runner', 'agents'].join('/') + '/';
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      if (name === 'node_modules' || name === 'dist' || name === 'storybook-static') return [];
      const p = join(dir, name);
      if (statSync(p).isDirectory()) return walk(p);
      return /\.(ts|tsx|mjs|css)$/.test(name) ? [p] : [];
    });

  it('core and web sources do not reference the runner agent folders', () => {
    const roots = [
      fileURLToPath(new URL('../../src', import.meta.url)),
      fileURLToPath(new URL('../../../../apps/web/src', import.meta.url)),
    ];
    const hits = roots.flatMap(walk).filter((f) => readFileSync(f, 'utf8').includes(needle));
    expect(hits).toEqual([]);
  });
});
