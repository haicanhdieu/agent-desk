import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineAgentPackage, type AgentManifest, type AgentPackage } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { createAgentRegistry } from '../../src/agents/registry';
import { BUILTIN_AGENT_PACKAGES } from '../../src/providers/builtin';
import { agentPluginStores } from '../../src/plugins/select-plugins';

const base = BUILTIN_AGENT_PACKAGES[0];
if (base === undefined) throw new Error('no builtin agent package');

// The builtin manifest minus the optional hints, so a case sets only what it asserts on.
const { terminal: _terminal, agentPlugins: _agentPlugins, ...bare } = base.manifest;
const manifestOf = (over: Partial<AgentManifest>): AgentManifest => ({ ...bare, ...over });

const vendor = (id: string, over: Partial<AgentManifest>): AgentPackage =>
  defineAgentPackage({ manifest: manifestOf({ id, ...over }), create: base.create });

describe('agentPluginStores reads the manifest', () => {
  it('returns the settings file and the default stores each manifest declares', () => {
    const stores = agentPluginStores([
      manifestOf({
        id: 'vendor-a',
        agentPlugins: { settingsPath: '.vendor/settings.json', defaultStores: ['store-one', 'store-two'] },
      }),
    ]);
    expect(stores).toEqual([
      { agentId: 'vendor-a', settingsPath: '.vendor/settings.json', defaultStores: ['store-one', 'store-two'] },
    ]);
  });

  it('leaves out an agent whose manifest declares no CLI plugins', () => {
    expect(agentPluginStores([manifestOf({ id: 'vendor-b' })])).toEqual([]);
  });

  it('every builtin agent that declares CLI plugins is listed with its own settings path', () => {
    const manifests = BUILTIN_AGENT_PACKAGES.map((p) => p.manifest);
    const listed = agentPluginStores(manifests);
    const declared = manifests.flatMap((m) => (m.agentPlugins ? [m.id] : []));
    expect(listed.map((l) => l.agentId)).toEqual(declared);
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
        agentPlugins: { settingsPath: '.a/settings.json', defaultStores: ['s'] },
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
      agentPlugins: { settingsPath: '.a/settings.json', defaultStores: ['s'] },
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
