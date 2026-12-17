import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentDto, AgentPluginDto } from '@agentdesk/contracts';
import { agentFixtures } from '@/mocks/dto/agents';
import { agentPluginDtos } from '@/mocks/dto/plugins';
import { skillFoldersOf } from './skillFolders';

const base = agentFixtures[0];
const basePlugin = agentPluginDtos[0];
if (!base || !basePlugin) throw new Error('fixtures missing');

const vendorAgent: AgentDto = { ...base, provider: 'vendor', isDefault: true };
const vendorPlugin: AgentPluginDto = { ...basePlugin, id: 'vendor', skillFolder: '.vendor/skills' };

describe('skillFoldersOf', () => {
  it('reads the default agent skill folder from its manifest', () => {
    const folders = skillFoldersOf([vendorAgent], [vendorPlugin]);
    expect(folders).toContain('.vendor/skills');
  });

  it('uses the first registry agent when the project has no default agent', () => {
    const folders = skillFoldersOf([{ ...vendorAgent, isDefault: false }], [vendorPlugin]);
    expect(folders).toContain('.vendor/skills');
  });

  it('names no folder until the agents have loaded', () => {
    expect(skillFoldersOf(undefined, [vendorPlugin])).toBeUndefined();
  });

  it('names no folder until the plugin manifests have loaded', () => {
    expect(skillFoldersOf([vendorAgent], undefined)).toBeUndefined();
  });

  it('names no folder when there is neither a default agent nor a registry agent', () => {
    expect(skillFoldersOf([], [])).toBeUndefined();
  });
});

describe('agent runner paths', () => {
  it('web source has no reference to the runner image agent folders', () => {
    const root = join(process.cwd(), 'src');
    const needle = ['images', 'runner', 'agents'].join('/');
    const hits = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.(ts|tsx|css)$/.test(f) && !f.endsWith('skillFolders.test.ts'))
      .filter((f) => readFileSync(join(root, f), 'utf8').includes(needle));
    expect(hits).toEqual([]);
  });
});
