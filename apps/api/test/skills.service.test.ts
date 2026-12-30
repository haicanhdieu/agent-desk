import { describe, expect, it, vi } from 'vitest';
import type { Db } from '@agentdesk/db';
import { BUILTIN_AGENT_PACKAGES, createAgentRegistry, type PluginHost } from '@agentdesk/core';
import { PluginsService } from '../src/setup/plugins.service';
import { SkillsService } from '../src/skills/skills.service';

const ORG = { orgId: '11111111-1111-4111-8111-111111111111', userId: 'u1' } as const;
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const CODEX = BUILTIN_AGENT_PACKAGES.find((p) => p.manifest.id === 'codex');

/** An agent that no built-in names: its folders and settings file exist only in its manifest. */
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
  };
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
