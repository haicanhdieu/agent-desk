import { describe, expect, it, vi } from 'vitest';
import {
  createConfiguredProviderRegistry,
  createProviderRegistry,
  resolvePluginConfig,
} from '../../src/providers/registry';
import { stubProviderPackage } from '../../src/providers/testing';

const deps = () => ({
  config: {},
  fetch: globalThis.fetch,
  now: () => new Date(),
  publicOrigin: 'http://localhost',
  log: { warn: () => undefined },
});

const log = () => ({ warn: vi.fn<(f: object, m: string) => void>() });

describe('plugin config', () => {
  it('a relative FAKE_STATE_DIR in the env gives way to the deployment config, which is resolved against the repo root', () => {
    // The api and the worker run in different folders: a relative path read from the env would split their fake state.
    const plugin = resolvePluginConfig(
      { FAKE_STATE_DIR: '/repo/.agentdesk/fake' },
      { FAKE_STATE_DIR: '.agentdesk/fake' },
    );
    expect(plugin['FAKE_STATE_DIR']).toBe('/repo/.agentdesk/fake');
  });

  it('without a deployment value the env value stays', () => {
    expect(resolvePluginConfig({}, { FAKE_STATE_DIR: '/elsewhere' })['FAKE_STATE_DIR']).toBe('/elsewhere');
  });
});

describe('provider registry', () => {
  it('unknown PROVIDER_PLUGINS id throws at boot', () => {
    expect(() =>
      createProviderRegistry({
        enabled: ['nope-code'],
        packages: [stubProviderPackage({ id: 'alpha' })],
        deps,
        log: log(),
      }),
    ).toThrow(/nope-code/);
  });

  it('unsupported contract major is left out with a log line naming id and version', () => {
    const l = log();
    const registry = createProviderRegistry({
      enabled: ['alpha-code', 'beta-code'],
      packages: [stubProviderPackage({ id: 'alpha', contractVersion: '2.0.0' }), stubProviderPackage({ id: 'beta' })],
      deps,
      log: l,
    });
    expect(registry.get('alpha')).toBeNull();
    expect(registry.list().map((p) => p.manifest.id)).toEqual(['beta']);
    expect(l.warn).toHaveBeenCalledTimes(1);
    const [fields] = l.warn.mock.calls[0] ?? [];
    expect(fields).toMatchObject({ provider: 'alpha', contractVersion: '2.0.0' });
  });

  it('identity is installed with any capability of the provider', () => {
    const registry = createProviderRegistry({
      enabled: ['alpha-board'],
      packages: [stubProviderPackage({ id: 'alpha', offers: { code: true, board: true, identity: true } })],
      deps,
      log: log(),
    });
    expect(registry.get('alpha')?.capabilities).toEqual({ code: false, board: true, identity: true });
  });

  it('fake-board and fake-board-board resolve to different providers', () => {
    const registry = createProviderRegistry({
      enabled: ['fake-board', 'fake-board-board'],
      packages: [
        stubProviderPackage({ id: 'fake', offers: { code: false, board: true, identity: false } }),
        stubProviderPackage({ id: 'fake-board', offers: { code: false, board: true, identity: false } }),
      ],
      deps,
      log: log(),
    });
    expect(registry.list().map((p) => p.manifest.id)).toEqual(['fake', 'fake-board']);
    expect(registry.get('fake')?.capabilities.board).toBe(true);
    expect(registry.get('fake-board')?.capabilities.board).toBe(true);
    expect(registry.get('fake')).not.toBe(registry.get('fake-board'));
  });

  it('runtime is created lazily once', () => {
    const pkg = stubProviderPackage({ id: 'alpha' });
    const create = vi.spyOn(pkg, 'create');
    const registry = createProviderRegistry({ enabled: ['alpha-code'], packages: [pkg], deps, log: log() });
    expect(create).not.toHaveBeenCalled();
    const p = registry.get('alpha');
    expect(p?.runtime()).toBe(p?.runtime());
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('a package not listed is never created', () => {
    const listed = stubProviderPackage({ id: 'alpha' });
    const other = stubProviderPackage({ id: 'beta' });
    const create = vi.spyOn(other, 'create');
    const registry = createProviderRegistry({ enabled: ['alpha-code'], packages: [listed, other], deps, log: log() });
    expect(registry.get('beta')).toBeNull();
    registry.list().forEach((p) => p.runtime());
    expect(create).not.toHaveBeenCalled();
  });

  it('BUILTIN_PROVIDER_PACKAGES create real runtimes for github, gitlab, fake and fake-board', () => {
    const registry = createConfiguredProviderRegistry(
      {
        PROVIDER_PLUGINS: [
          'github-code',
          'github-board',
          'gitlab-code',
          'gitlab-board',
          'fake-code',
          'fake-board',
          'fake-board-board',
        ],
        PUBLIC_ORIGIN: 'http://localhost:5173',
      },
      { FAKE_STATE_DIR: '.agentdesk/fake' },
      { now: () => new Date() },
      log(),
    );
    expect(registry.list().map((p) => p.manifest.id)).toEqual(['github', 'gitlab', 'fake', 'fake-board']);
    expect(registry.get('github')?.runtime().board).toBeDefined();
    expect(registry.get('github')?.runtime().code).toBeDefined();
    expect(registry.get('gitlab')?.runtime().board).toBeDefined();
    expect(registry.get('gitlab')?.runtime().code).toBeDefined();
    expect(registry.get('fake')?.runtime().code).toBeDefined();
    expect(registry.get('fake-board')?.runtime().board).toBeDefined();
  });

  it('registry lists jira and trello manifests when enabled', () => {
    const registry = createConfiguredProviderRegistry(
      { PROVIDER_PLUGINS: ['jira-board', 'trello-board'], PUBLIC_ORIGIN: 'http://localhost:5173' },
      {},
      { now: () => new Date() },
      log(),
    );
    expect(registry.list().map((p) => p.manifest.id)).toEqual(['jira', 'trello']);
    expect(registry.list().map((p) => p.manifest.displayName)).toEqual(['Jira', 'Trello']);
    expect(registry.get('jira')?.capabilities).toEqual({ code: false, board: true, identity: true });
    expect(registry.get('trello')?.capabilities).toEqual({ code: false, board: true, identity: true });
  });
});
