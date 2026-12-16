import { describe, expect, it } from 'vitest';
import { ids } from '../dto/ids';
import { mockDb } from './db';
import { applyPluginsScenario, availablePlugins, listOrgPlugins, listPlatformPlugins } from './plugins';

describe('the plugins mock default seed', () => {
  it('seeds every plugin enabled at the platform and the org (no setting means on)', () => {
    mockDb.reset();
    const platform = listPlatformPlugins();
    expect(platform.length).toBeGreaterThan(0);
    expect(platform.every((p) => p.enabled && !p.explicit)).toBe(true);
    const org = listOrgPlugins(ids.org.alice);
    expect(org.map((p) => p.id)).toEqual(platform.map((p) => p.id));
    expect(org.every((p) => p.enabled)).toBe(true);
  });

  it('offers every agent plugin in the picker by default', () => {
    mockDb.reset();
    expect(availablePlugins(ids.org.alice).agents.map((a) => a.id)).toEqual(['claude', 'codex', 'opencode']);
  });

  it('the mixed scenario seeds the story fixture: Codex off at the platform, OpenCode off in the org', () => {
    mockDb.reset();
    applyPluginsScenario('mixed');
    expect(listPlatformPlugins().find((p) => p.id === 'codex')?.enabled).toBe(false);
    expect(availablePlugins(ids.org.alice).agents.map((a) => a.id)).toEqual(['claude']);
    mockDb.reset();
  });
});
