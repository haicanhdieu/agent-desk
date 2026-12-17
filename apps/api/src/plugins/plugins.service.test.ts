import { describe, expect, it } from 'vitest';
import {
  BUILTIN_AGENT_PACKAGES,
  FakePluginAvailability,
  createAgentRegistry,
  createConfiguredProviderRegistry,
  systemClock,
} from '@agentdesk/core';
import type { Db } from '@agentdesk/db';
import type { Config } from '../config/config.module';
import { PluginsService } from './plugins.service';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ADMIN = 'user-1';
const log = { warn: () => undefined };

function build(opts: { envDefault?: boolean; plugins?: string } = {}) {
  const list = (opts.plugins ?? 'github-code,github-board,jira-board,claude-agent,codex-agent').split(',');
  const config = {
    PROVIDER_PLUGINS: list,
    PUBLIC_ORIGIN: 'http://localhost:5173',
    PLUGINS_DEFAULT_ENABLED: opts.envDefault ?? true,
  } as Config;
  const providers = createConfiguredProviderRegistry(config, {}, systemClock, log);
  const agents = createAgentRegistry({ enabled: list, packages: BUILTIN_AGENT_PACKAGES, log });
  const availability = new FakePluginAvailability({ envDefault: opts.envDefault ?? true });
  // These cases read through `availability` only; the writes and their audit rows run against Postgres in the int test.
  const db = {} as Db;
  return { service: new PluginsService(providers, agents, availability, config, db), availability };
}

describe('platform list', () => {
  it('lists one row per installed plugin by its short id with every kind it offers, and no login id', async () => {
    const { service } = build();
    const rows = await service.platformList();
    expect(rows.map((r) => [r.kinds, r.id])).toEqual([
      [['agent'], 'claude'],
      [['agent'], 'codex'],
      [['repo', 'board'], 'github'],
      [['board'], 'jira'],
    ]);
    expect(rows.every((r) => r.enabled && !r.explicit)).toBe(true);
  });

  it('marks a plugin Disabled by default when the env default is off, until a platform row exists', async () => {
    const { service, availability } = build({ envDefault: false });
    expect((await service.platformList()).every((r) => !r.enabled && !r.explicit)).toBe(true);
    await availability.setPlatform('claude-agent', true, ADMIN);
    const claude = (await service.platformList()).find((r) => r.id === 'claude');
    expect(claude).toMatchObject({ enabled: true, explicit: true });
  });

  it('shows a connector as enabled when any of its capabilities is, and explicit when any row exists', async () => {
    const { service, availability } = build();
    await availability.setPlatform('github-code', false, ADMIN);
    expect((await service.platformList()).find((r) => r.id === 'github')).toMatchObject({
      enabled: true,
      explicit: true,
    });
    await availability.setPlatform('github-board', false, ADMIN);
    expect((await service.platformList()).find((r) => r.id === 'github')).toMatchObject({
      enabled: false,
      explicit: true,
    });
  });
});

describe('plugin capability ids', () => {
  it('maps an agent to its one agent id and a connector to the capability ids it installs', () => {
    const { service } = build();
    expect(service.capabilityIds('claude')).toEqual(['claude-agent']);
    expect(service.capabilityIds('github')).toEqual(['github-code', 'github-board']);
    expect(service.capabilityIds('jira')).toEqual(['jira-board']);
  });

  it('answers 404 for a capability id, an uninstalled plugin and an unknown id', () => {
    const { service } = build();
    for (const id of ['github-code', 'claude-agent', 'opencode', 'nope']) {
      expect(() => service.capabilityIds(id)).toThrowError(/not found/i);
    }
  });
});

describe('org list', () => {
  it('lists only platform-enabled plugins, enabled by default, with the org own setting', async () => {
    const { service, availability } = build();
    await availability.setPlatform('codex-agent', false, ADMIN);
    await availability.setOrg(ORG_A, 'claude-agent', false, ADMIN);
    const a = await service.orgList(ORG_A);
    expect(a.map((r) => r.id)).not.toContain('codex');
    expect(a.find((r) => r.id === 'claude')).toMatchObject({ enabled: false, explicit: true });
    expect(a.find((r) => r.id === 'github')).toMatchObject({ enabled: true, explicit: false });
    const b = await service.orgList(ORG_B);
    expect(b.find((r) => r.id === 'claude')).toMatchObject({ enabled: true, explicit: false });
  });

  it('reports a platform-disabled plugin as not settable and keeps an org row hidden, then honours it again', async () => {
    const { service, availability } = build();
    await availability.setOrg(ORG_A, 'codex-agent', false, ADMIN);
    await availability.setPlatform('codex-agent', false, ADMIN);
    expect(await service.orgSettable('codex')).toBe(false);
    expect((await service.orgList(ORG_A)).map((r) => r.id)).not.toContain('codex');
    await availability.setPlatform('codex-agent', true, ADMIN);
    expect(await service.orgSettable('codex')).toBe(true);
    expect((await service.orgList(ORG_A)).find((r) => r.id === 'codex')).toMatchObject({ enabled: false });
  });
});

describe('effectiveFor', () => {
  it('offers the agents and connectors enabled at both levels', async () => {
    const { service, availability } = build();
    await availability.setPlatform('codex-agent', false, ADMIN);
    await availability.setOrg(ORG_A, 'claude-agent', false, ADMIN);
    const a = await service.effectiveFor(ORG_A);
    expect(a.agents.map((x) => x.id)).toEqual([]);
    expect(a.connectors.map((c) => c.id).sort()).toEqual(['github', 'jira']);
    const b = await service.effectiveFor(ORG_B);
    expect(b.agents.map((x) => x.id)).toEqual(['claude']);
  });

  it("carries each agent's skill folder, reserved env prefixes, terminal hint and agent plugins", async () => {
    const { service } = build({ plugins: 'claude-agent,opencode-agent' });
    const { agents } = await service.effectiveFor(ORG_A);
    const claude = agents.find((x) => x.id === 'claude');
    expect(claude).toMatchObject({
      skillFolder: '.claude/skills',
      reservedEnvPrefixes: ['ANTHROPIC_', 'CLAUDE_'],
      agentPlugins: { settingsPath: '.claude/settings.json' },
    });
    expect(claude).not.toHaveProperty('terminal');
    expect(agents.find((x) => x.id === 'opencode')).toMatchObject({
      skillFolder: '.opencode/skills',
      reservedEnvPrefixes: ['OPENCODE_'],
      terminal: { themeRemap: '232' },
    });
  });

  it('turns a connector capability off when only that capability plugin is disabled', async () => {
    const { service, availability } = build();
    await availability.setOrg(ORG_A, 'github-board', false, ADMIN);
    const github = (await service.effectiveFor(ORG_A)).connectors.find((c) => c.id === 'github');
    expect(github?.capabilities).toMatchObject({ code: true, board: false });
    await availability.setOrg(ORG_A, 'github-code', false, ADMIN);
    expect((await service.effectiveFor(ORG_A)).connectors.map((c) => c.id)).toEqual(['jira']);
  });

  it('offers nothing when the env default is off and nothing was enabled', async () => {
    const { service } = build({ envDefault: false });
    expect(await service.effectiveFor(ORG_A)).toEqual({ connectors: [], agents: [] });
  });
});
