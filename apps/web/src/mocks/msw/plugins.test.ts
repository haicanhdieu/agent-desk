import { describe, expect, it } from 'vitest';
import { ids } from '../dto/ids';
import { mockDb } from './db';
import { applyManagedWebhookScenario, resetManagedWebhookMock, seedUninstalledProvider } from './connections';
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
    expect(availablePlugins(ids.org.alice).agents.map((a) => a.id)).toEqual([
      'claude',
      'codex',
      'opencode',
      'gemini-cli',
      'github-copilot-cli',
    ]);
  });

  it('offers every installed board connector by default, Trello included (BR-9)', () => {
    mockDb.reset();
    const ids_ = availablePlugins(ids.org.alice).connectors.map((c) => c.id);
    expect(ids_).toEqual(expect.arrayContaining(['github', 'gitlab', 'jira', 'trello', 'fake', 'fake-board']));
  });

  it('offers the managed fixtures too while the managed-webhook mock is on (Acme Board)', () => {
    mockDb.reset();
    applyManagedWebhookScenario({});
    expect(availablePlugins(ids.org.alice).connectors.map((c) => c.id)).toContain('acme-board');
    resetManagedWebhookMock();
  });

  it('offers no connector when the platform has no plugins (the empty scenario)', () => {
    mockDb.reset();
    applyPluginsScenario('empty');
    expect(availablePlugins(ids.org.alice).connectors).toEqual([]);
    mockDb.reset();
  });

  it('drops Trello once the deployment no longer has it installed', () => {
    mockDb.reset();
    seedUninstalledProvider();
    expect(availablePlugins(ids.org.alice).connectors.map((c) => c.id)).not.toContain('trello');
    mockDb.reset();
  });

  it('the mixed scenario seeds the story fixture: Codex off at the platform, OpenCode off in the org', () => {
    mockDb.reset();
    applyPluginsScenario('mixed');
    expect(listPlatformPlugins().find((p) => p.id === 'codex')?.enabled).toBe(false);
    expect(availablePlugins(ids.org.alice).agents.map((a) => a.id)).toEqual(['claude']);
    mockDb.reset();
  });
});
