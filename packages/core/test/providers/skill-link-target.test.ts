import { describe, expect, it } from 'vitest';
import { SKILL_STORE_FOLDER, skillLinkFolder, skillLinkTarget } from '@agentdesk/contracts';
import { SKILL_STORE_FOLDER as PLUGIN_STORE, skillLinkTarget as pluginTarget } from '@agentdesk/plugin-sdk';
import { BUILTIN_AGENT_PACKAGES } from '../../src';

// A plugin may not import contracts, so the shared store folder and the link target are written in both. They must agree.
describe('shared skill store: contracts and plugin-sdk agree', () => {
  it('name the same store folder', () => {
    expect(PLUGIN_STORE).toBe(SKILL_STORE_FOLDER);
  });

  it.each(BUILTIN_AGENT_PACKAGES.map((p) => p.manifest.id))('build the same relative target for %s', (kind) => {
    const folder = skillLinkFolder(kind);
    expect(pluginTarget(folder, 'fix')).toBe(skillLinkTarget(folder, 'fix'));
    expect(pluginTarget(folder, 'fix')).toBe('../../.agent/skills/fix');
  });
});
