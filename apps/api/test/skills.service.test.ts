import { Logger } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { PLUGIN_PREVIEW_MAX } from '@agentdesk/contracts';
import type { Db } from '@agentdesk/db';
import { BUILTIN_AGENT_PACKAGES, createAgentRegistry, type PluginHost } from '@agentdesk/core';
import { PluginsService } from '../src/setup/plugins.service';
import { SkillsService } from '../src/skills/skills.service';

const ORG = { orgId: '11111111-1111-4111-8111-111111111111', userId: 'u1' } as const;
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const CODEX = BUILTIN_AGENT_PACKAGES.find((p) => p.manifest.id === 'codex');

/** An agent that no built-in names: its folders, settings file and config format exist only in its package. */
function foreignAgent(): (typeof BUILTIN_AGENT_PACKAGES)[number] {
  if (!CODEX) throw new Error('codex agent package missing');
  return {
    ...CODEX,
    manifest: {
      ...CODEX.manifest,
      id: 'foreign',
      skillFolder: '.foreign/skills',
      agentPlugins: { settingsPath: '.foreign/settings.json' },
      pluginConfigPaths: ['.foreign/settings.json'],
    },
    previewPlugins: (files) => ({
      plugins: files.map((f) => ({ id: `${f.text}@vendor`, name: f.text, store: 'vendor' })),
      unreadable: false,
    }),
  };
}

function previewOf(pkg: ReturnType<typeof foreignAgent>) {
  if (!pkg.previewPlugins) throw new Error('the package has no preview');
  return pkg.previewPlugins;
}

const registry = () =>
  createAgentRegistry({ enabled: ['foreign-agent'], packages: [foreignAgent()], log: { warn: () => undefined } });

/** A db whose transaction answers the two selects of `codeHostFor`: the project row, then its agents. */
function stubDb(configured: { id: string; name: string; provider: string; isDefault: boolean }[]): Db {
  const answers = [[{ repoPath: 'o/r', defaultBranch: 'main', codeConnectionId: 'c1' }], configured];
  const select = () => {
    const rows = answers.shift() ?? [];
    type Chain = Promise<unknown[]> & Record<'from' | 'where' | 'orderBy' | 'limit', () => Chain>;
    const chain: Chain = Object.assign(Promise.resolve(rows), {
      from: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
    });
    return chain;
  };
  const tx = { execute: async () => undefined, select };
  // Only `orm.transaction` is reached through `withOrg`; the rest of Db is not used by `codeHostFor`.
  return { orm: { transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) } } as unknown as Db;
}

function stubHost(readRepoFile: (path: string) => Promise<string | null>): PluginHost {
  // `codeHostFor` only calls `load` and then builds closures over `code()`; no other method is touched.
  return {
    load: async () => ({ code: () => ({ readRepoFile: (_p: unknown, path: string) => readRepoFile(path) }) }),
  } as unknown as PluginHost;
}

describe('skills service: agent folders come from the manifests', () => {
  it('uses the manifest skill folder of the default agent and of every configured agent', async () => {
    const service = new SkillsService(
      stubDb([{ id: 'a1', name: 'Foreign', provider: 'foreign', isDefault: true }]),
      stubHost(async () => null),
      registry(),
    );
    const { project, agents } = await service.codeHostFor(ORG, PROJECT_ID);
    expect(project.skillFolders).toEqual(['.agent/skills', '.foreign/skills', '.agents/skills']);
    expect(project.linkFolders).toEqual(['.foreign/skills']);
    expect(agents).toEqual([{ id: 'a1', name: 'Foreign', provider: 'foreign', folder: '.foreign/skills' }]);
  });
});

describe('plugins service: the settings file comes from the agent manifest', () => {
  it('reads agentPlugins.settingsPath of the default agent', async () => {
    const read = vi.fn(async (_path: string) => null);
    const skills = new SkillsService(
      stubDb([{ id: 'a1', name: 'Foreign', provider: 'foreign', isDefault: true }]),
      stubHost(read),
      registry(),
    );
    const result = await new PluginsService(skills, registry()).get(ORG, PROJECT_ID);
    expect(read).toHaveBeenCalledWith('.foreign/settings.json');
    expect(result).toEqual({
      plugins: [],
      settingsPath: '.foreign/settings.json',
      settingsError: null,
      agents: [
        {
          kind: 'foreign',
          isDefault: true,
          status: 'no_config',
          configPaths: ['.foreign/settings.json'],
          foundPaths: [],
          plugins: [],
        },
      ],
    });
  });

  it('previews nothing for a default agent with no settings file it can read, even if another agent has one', async () => {
    if (!CODEX) throw new Error('codex agent package missing');
    const both = createAgentRegistry({
      enabled: ['foreign-agent', 'codex-agent'],
      packages: [foreignAgent(), CODEX],
      log: { warn: () => undefined },
    });
    const read = vi.fn(async (_path: string) => null);
    const skills = new SkillsService(
      stubDb([{ id: 'a1', name: 'Codex', provider: 'codex', isDefault: true }]),
      stubHost(read),
      both,
    );
    const result = await new PluginsService(skills, both).get(ORG, PROJECT_ID);
    expect(read.mock.calls).toEqual([['.codex/config.toml']]);
    expect(result).toMatchObject({ plugins: [], settingsPath: null, settingsError: null });
    expect(result.agents).toMatchObject([{ kind: 'codex', status: 'no_config' }]);
  });

  it('has no preview for a configured kind that no installed agent plugin declares', async () => {
    const read = vi.fn(async (_path: string) => null);
    const skills = new SkillsService(
      stubDb([{ id: 'a1', name: 'Gone', provider: 'gone', isDefault: true }]),
      stubHost(read),
      registry(),
    );
    const result = await new PluginsService(skills, registry()).get(ORG, PROJECT_ID);
    expect(read).not.toHaveBeenCalled();
    expect(result.agents).toEqual([
      { kind: 'gone', isDefault: true, status: 'no_preview', configPaths: [], foundPaths: [], plugins: [] },
    ]);
  });
});

describe('plugins service: the agent package previews its own config files', () => {
  async function previewWith(pkg: ReturnType<typeof foreignAgent>) {
    const agents = createAgentRegistry({ enabled: ['foreign-agent'], packages: [pkg], log: { warn: () => undefined } });
    const skills = new SkillsService(
      stubDb([{ id: 'a1', name: 'Foreign', provider: 'foreign', isDefault: true }]),
      stubHost(async () => 'alpha'),
      agents,
    );
    return new PluginsService(skills, agents).get(ORG, PROJECT_ID);
  }
  const PLANNED = { id: 'alpha@vendor', name: 'alpha', store: 'vendor', state: 'will_install' };

  it('lists what previewPlugins reads from the files the repo has', async () => {
    const previewPlugins = vi.fn(previewOf(foreignAgent()));
    const result = await previewWith({ ...foreignAgent(), previewPlugins });
    expect(previewPlugins).toHaveBeenCalledWith([{ path: '.foreign/settings.json', text: 'alpha' }]);
    expect(result).toMatchObject({ plugins: [PLANNED], settingsPath: '.foreign/settings.json', settingsError: null });
    expect(result.agents).toMatchObject([{ status: 'listed', plugins: [PLANNED] }]);
  });

  it('has no preview for an agent whose package has no previewPlugins', async () => {
    const { previewPlugins: _none, ...pkg } = foreignAgent();
    const result = await previewWith(pkg);
    expect(result).toMatchObject({ plugins: [], settingsPath: null, settingsError: null });
    expect(result.agents).toMatchObject([{ status: 'no_preview', plugins: [] }]);
  });

  it('is unreadable, keeping what could be read, when the preview could not read part of a file', async () => {
    const read = previewOf(foreignAgent());
    const result = await previewWith({
      ...foreignAgent(),
      previewPlugins: (files) => ({ ...read(files), unreadable: true }),
    });
    expect(result).toMatchObject({ plugins: [], settingsError: 'unreadable' });
    expect(result.agents).toMatchObject([{ status: 'unreadable', plugins: [PLANNED] }]);
  });

  it('cuts a list longer than the limit and says how many more there are', async () => {
    const many = Array.from({ length: PLUGIN_PREVIEW_MAX + 3 }, (_, i) => ({
      id: `p${i}@vendor`,
      name: `p${i}`,
      store: 'vendor',
    }));
    const result = await previewWith({
      ...foreignAgent(),
      previewPlugins: () => ({ plugins: many, unreadable: false }),
    });
    expect(result.plugins).toHaveLength(PLUGIN_PREVIEW_MAX);
    expect(result.agents[0]?.plugins).toHaveLength(PLUGIN_PREVIEW_MAX);
    expect(result.agents[0]?.more).toBe(3);
  });

  it('is unreadable when previewPlugins throws, and its message is not logged', async () => {
    const logged = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const result = await previewWith({
        ...foreignAgent(),
        previewPlugins: () => {
          throw new TypeError('quoted repo text');
        },
      });
      expect(result.agents).toMatchObject([{ status: 'unreadable', plugins: [] }]);
      expect(logged.mock.calls.flat().join(' ')).toContain('TypeError');
      expect(logged.mock.calls.flat().join(' ')).not.toContain('quoted repo text');
    } finally {
      logged.mockRestore();
    }
  });
});
