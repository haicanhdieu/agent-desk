import type { lookup as dnsLookup } from 'node:dns';
import { MockAgent } from 'undici';
import { describe, expect, it, vi } from 'vitest';
import type { Db } from '@agentdesk/db';
import { agentPluginId, type ProviderPackage, type WebhookAdminPart } from '@agentdesk/plugin-sdk';
import { claudeAgent } from '@agentdesk/plugin-claude-agent';
import { FakePluginAvailability } from '../../src/plugins/availability';
import { BUILTIN_AGENT_PACKAGES, pricingProviders } from '../../src/providers/builtin';
import { ConnectionUnavailableError } from '../../src/providers/errors';
import { createPluginHost } from '../../src/providers/host';
import { MemorySecretStore } from '../../src/secrets/memory-secret-store';
import { toProviderDto } from '../../src/providers/to-dto';
import {
  createConfiguredProviderRegistry,
  createGuardedPluginFetch,
  createProviderRegistry,
  resolvePluginConfig,
} from '../../src/providers/registry';
import { createGuardedAgent } from '../../src/net/guarded-http';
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
      packages: [stubProviderPackage({ id: 'alpha', contractVersion: '1.0.0' }), stubProviderPackage({ id: 'beta' })],
      deps,
      log: l,
    });
    expect(registry.get('alpha')).toBeNull();
    expect(registry.list().map((p) => p.manifest.id)).toEqual(['beta']);
    expect(l.warn).toHaveBeenCalledTimes(1);
    const [fields] = l.warn.mock.calls[0] ?? [];
    expect(fields).toMatchObject({ provider: 'alpha', contractVersion: '1.0.0' });
  });

  it('directory is installed with any capability of the provider', () => {
    const registry = createProviderRegistry({
      enabled: ['alpha-board'],
      packages: [stubProviderPackage({ id: 'alpha', offers: { code: true, board: true, directory: true } })],
      deps,
      log: log(),
    });
    expect(registry.get('alpha')?.capabilities).toEqual({ code: false, board: true, directory: true });
  });

  it('fake-board and fake-board-board resolve to different providers', () => {
    const registry = createProviderRegistry({
      enabled: ['fake-board', 'fake-board-board'],
      packages: [
        stubProviderPackage({ id: 'fake', offers: { code: false, board: true } }),
        stubProviderPackage({ id: 'fake-board', offers: { code: false, board: true } }),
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
    expect(registry.get('jira')?.capabilities).toEqual({ code: false, board: true, directory: true });
    expect(registry.get('trello')?.capabilities).toEqual({ code: false, board: true, directory: true });
  });

  it('agent plugin ids in the list are not provider ids and are ignored by the provider registry', () => {
    const registry = createConfiguredProviderRegistry(
      { PROVIDER_PLUGINS: ['github-code', 'claude-agent', 'codex-agent'], PUBLIC_ORIGIN: 'http://localhost:5173' },
      {},
      { now: () => new Date() },
      log(),
    );
    expect(registry.list().map((p) => p.manifest.id)).toEqual(['github']);
  });

  it('an id that no provider or agent package offers stops boot', () => {
    expect(() =>
      createConfiguredProviderRegistry(
        { PROVIDER_PLUGINS: ['github-code', 'nope-agent'], PUBLIC_ORIGIN: 'http://localhost:5173' },
        {},
        { now: () => new Date() },
        log(),
      ),
    ).toThrow(/unknown plugin ids: nope-agent/);
  });

  it('two agent packages with one id stop boot', () => {
    expect(() =>
      createConfiguredProviderRegistry(
        { PROVIDER_PLUGINS: ['claude-agent'], PUBLIC_ORIGIN: 'http://localhost:5173' },
        {},
        { now: () => new Date() },
        log(),
        undefined,
        [claudeAgent, claudeAgent],
      ),
    ).toThrow(/more than one plugin: claude-agent/);
  });

  it('BUILTIN_AGENT_PACKAGES are the claude, codex, opencode, gemini-cli and github-copilot-cli agents', () => {
    expect(BUILTIN_AGENT_PACKAGES.map((p) => agentPluginId(p.manifest))).toEqual([
      'claude-agent',
      'codex-agent',
      'opencode-agent',
      'gemini-cli-agent',
      'github-copilot-cli-agent',
    ]);
  });

  it('pricingProviders lists the price providers named by the agent manifests', () => {
    expect(pricingProviders()).toEqual(['anthropic']);
  });

  it('the jira manifest is accepted at 2.21.0', () => {
    const registry = createConfiguredProviderRegistry(
      { PROVIDER_PLUGINS: ['jira-board'], PUBLIC_ORIGIN: 'http://localhost:5173' },
      {},
      { now: () => new Date() },
      log(),
    );
    expect(registry.get('jira')?.manifest.contractVersion).toBe('2.21.0');
  });
});

describe('managed webhook binding and provider dto', () => {
  const admin: WebhookAdminPart = {
    list: async () => [],
    create: async () => ({ id: 'w1' }),
    remove: async () => undefined,
  };

  function managedPackage(): ProviderPackage {
    const base = stubProviderPackage({ id: 'alpha', runtime: { webhookAdmin: admin } });
    return {
      ...base,
      manifest: {
        ...base.manifest,
        connect: [
          {
            id: 'form',
            label: 'Keys',
            description: 'Paste keys',
            kind: 'form',
            actsAsPerson: false,
            fields: [
              {
                key: 'apiKey',
                label: 'API key',
                type: 'text',
                help: 'Find it on the provider.',
                link: { label: 'Create token', url: 'https://example.test/token?key={apiKey}' },
                messages: { invalid: 'The key is not valid.' },
              },
            ],
            origin: { label: 'Allowed origin', help: 'Add it to the app.' },
            messages: { refused: { title: 'Refused', body: 'The provider refused the values.' } },
          },
        ],
        webhookSetup: {
          values: [],
          usesSecret: false,
          managed: { listensFor: 'comments', messages: { webhook_unreachable: 'No public address.' } },
        },
      },
    };
  }

  function hostFor(packages: ProviderPackage[], enabled: string[]) {
    const registry = createProviderRegistry({ enabled, packages, deps, log: log() });
    // The binding reads only the registry; the db is never touched by these two members.
    const db = {} as Db;
    return {
      registry,
      host: createPluginHost({
        db,
        secrets: new MemorySecretStore(),
        registry,
        clock: { now: () => new Date() },
        log: { warn: () => undefined },
      }),
    };
  }

  it('host.webhookAdmin returns the runtime part of an installed provider and undefined otherwise', () => {
    const { host } = hostFor([managedPackage(), stubProviderPackage({ id: 'beta' })], ['alpha-board', 'beta-board']);
    expect(host.webhookAdmin('alpha')).toBe(admin);
    expect(host.webhookAdmin('beta')).toBeUndefined();
    expect(host.webhookAdmin('missing')).toBeUndefined();
  });

  it('host.isManagedWebhook is true only when the manifest declares webhookSetup.managed', () => {
    const manual = stubProviderPackage({ id: 'beta' });
    const manualWithSetup = {
      ...manual,
      manifest: { ...manual.manifest, webhookSetup: { values: [], usesSecret: true } },
    };
    const { host } = hostFor([managedPackage(), manual], ['alpha-board', 'beta-board']);
    expect(host.isManagedWebhook('alpha')).toBe(true);
    expect(host.isManagedWebhook('beta')).toBe(false);
    expect(host.isManagedWebhook('missing')).toBe(false);
    const other = hostFor([manualWithSetup], ['beta-board']);
    expect(other.host.isManagedWebhook('beta')).toBe(false);
  });

  it('toProviderDto fills the form origin value with the origin of the public address, without a path', () => {
    const { registry } = hostFor([managedPackage()], ['alpha-board']);
    const p = registry.get('alpha');
    if (!p) throw new Error('alpha not installed');
    const dto = toProviderDto(p, { publicOrigin: 'https://desk.example.test/app' });
    const method = dto.connect[0];
    expect(method?.kind === 'form' ? method.origin : undefined).toEqual({
      label: 'Allowed origin',
      value: 'https://desk.example.test',
      help: 'Add it to the app.',
    });
  });

  it('toProviderDto keeps the port of the public address in the origin value', () => {
    const { registry } = hostFor([managedPackage()], ['alpha-board']);
    const p = registry.get('alpha');
    if (!p) throw new Error('alpha not installed');
    const dto = toProviderDto(p, { publicOrigin: 'http://localhost:5173/x?y=1' });
    const method = dto.connect[0];
    expect(method?.kind === 'form' ? method.origin?.value : undefined).toBe('http://localhost:5173');
  });

  it('toProviderDto carries field help, link, messages, form refusal text and managed webhook data through', () => {
    const { registry } = hostFor([managedPackage()], ['alpha-board']);
    const p = registry.get('alpha');
    if (!p) throw new Error('alpha not installed');
    const dto = toProviderDto(p, { publicOrigin: 'https://desk.example.test' });
    const method = dto.connect[0];
    if (method?.kind !== 'form') throw new Error('expected a form method');
    expect(method.fields[0]).toMatchObject({
      help: 'Find it on the provider.',
      link: { label: 'Create token', url: 'https://example.test/token?key={apiKey}' },
      messages: { invalid: 'The key is not valid.' },
    });
    expect(method.messages).toEqual({ refused: { title: 'Refused', body: 'The provider refused the values.' } });
    expect(dto.webhookSetup?.managed).toEqual({
      listensFor: 'comments',
      messages: { webhook_unreachable: 'No public address.' },
    });
  });

  describe('availability in the host view', () => {
    const ORG = '11111111-1111-4111-8111-111111111111';
    const row = {
      id: '33333333-3333-4333-8333-333333333333',
      orgId: ORG,
      provider: 'alpha',
      externalId: 'ext-1',
      config: {},
      status: 'active',
      capabilities: { code: true, board: true },
    };
    const alpha = () => stubProviderPackage({ id: 'alpha', runtime: { code: {} as never, board: {} as never } });

    function hostWith(availability: FakePluginAvailability) {
      const registry = createProviderRegistry({
        enabled: ['alpha-code', 'alpha-board'],
        packages: [alpha()],
        deps,
        log: log(),
      });
      return createPluginHost({
        db: {} as Db,
        secrets: new MemorySecretStore(),
        registry,
        clock: { now: () => new Date() },
        log: { warn: () => undefined },
        availability,
      });
    }

    it('a plugin the platform disabled binds like a removed plugin', async () => {
      const availability = new FakePluginAvailability();
      await availability.setPlatform('alpha-code', false, 'admin');
      await availability.setPlatform('alpha-board', false, 'admin');
      const bound = await hostWith(availability).bind(row, { credential: false });
      expect(bound.provider).toBeNull();
      expect(() => bound.code()).toThrow(ConnectionUnavailableError);
      expect(await bound.check()).toBe('unavailable');
    });

    it('a plugin the org disabled is unavailable for that org only', async () => {
      const availability = new FakePluginAvailability();
      await availability.setOrg(ORG, 'alpha-code', false, 'owner');
      await availability.setOrg(ORG, 'alpha-board', false, 'owner');
      const host = hostWith(availability);
      expect((await host.bind(row, { credential: false })).provider).toBeNull();
      const other = await host.bind({ ...row, orgId: '22222222-2222-4222-8222-222222222222' }, { credential: false });
      expect(other.provider?.manifest.id).toBe('alpha');
    });

    it('disabling one capability leaves the other served', async () => {
      const availability = new FakePluginAvailability();
      await availability.setPlatform('alpha-board', false, 'admin');
      const bound = await hostWith(availability).bind(row, { credential: false });
      expect(bound.provider?.capabilities).toMatchObject({ code: true, board: false });
      expect(() => bound.code()).not.toThrow();
      expect(() => bound.board()).toThrow(ConnectionUnavailableError);
    });
  });

  it('toProviderDto gives a manual provider no managed webhook data', () => {
    const base = stubProviderPackage({ id: 'beta' });
    const manual = { ...base, manifest: { ...base.manifest, webhookSetup: { values: [], usesSecret: true } } };
    const { registry } = hostFor([manual], ['beta-board']);
    const p = registry.get('beta');
    if (!p) throw new Error('beta not installed');
    const dto = toProviderDto(p, { publicOrigin: 'https://desk.example.test' });
    expect(dto.webhookSetup).not.toBeNull();
    expect(dto.webhookSetup).not.toHaveProperty('managed');
  });
});

describe('guarded plugin fetch', () => {
  const never = new MockAgent();
  never.disableNetConnect();

  it('refuses a loopback, private, link-local or localhost address before connecting', async () => {
    const guarded = createGuardedPluginFetch({ dispatcher: never });
    for (const url of [
      'http://127.0.0.1/x',
      'https://10.0.0.5/x',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/x',
      'https://localhost/x',
      'https://api.localhost./x',
    ]) {
      await expect(guarded(url)).rejects.toMatchObject({ kind: 'blocked_address' });
    }
  });

  it('refuses a name that resolves to a private address', async () => {
    const lookup = ((_h: string, _o: unknown, cb: (e: null, a: string, f: number) => void) =>
      cb(null, '10.1.2.3', 4)) as unknown as typeof dnsLookup;
    const guarded = createGuardedPluginFetch({ dispatcher: createGuardedAgent({ lookup }) });
    await expect(guarded('https://rebind.example.test/x')).rejects.toMatchObject({ kind: 'blocked_address' });
  });

  it('drops credential headers on a redirect to another origin and keeps them on the same origin', async () => {
    const seen: Record<string, string | string[] | undefined>[] = [];
    const agent = new MockAgent();
    agent.disableNetConnect();
    const guarded = createGuardedPluginFetch({ dispatcher: agent });
    for (const headers of [
      { Authorization: 'Bearer t', Cookie: 'a=b', 'Proxy-Authorization': 'x', 'X-Keep': '1' },
      [
        ['authorization', 'Bearer t'],
        ['x-keep', '1'],
      ] as [string, string][],
      new Headers({ Authorization: 'Bearer t', 'X-Keep': '1' }),
    ]) {
      agent
        .get('https://api.example.test')
        .intercept({ path: '/a' })
        .reply(302, '', { headers: { location: 'https://cdn.example.test/b' } });
      agent
        .get('https://cdn.example.test')
        .intercept({ path: '/b' })
        .reply(200, (opts) => {
          seen.push(opts.headers as Record<string, string>);
          return 'ok';
        });
      await guarded('https://api.example.test/a', { headers });
    }
    const lowered = seen.map((h) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v])));
    for (const h of lowered) {
      expect(h['authorization']).toBeUndefined();
      expect(h['cookie']).toBeUndefined();
      expect(h['proxy-authorization']).toBeUndefined();
      expect(h['x-keep']).toBe('1');
    }
  });

  it('keeps credential headers on a redirect within the same origin', async () => {
    const seen: Record<string, string>[] = [];
    const agent = new MockAgent();
    agent.disableNetConnect();
    const pool = agent.get('https://api.example.test');
    pool.intercept({ path: '/a' }).reply(302, '', { headers: { location: '/b' } });
    pool.intercept({ path: '/b' }).reply(200, (opts) => {
      seen.push(opts.headers as Record<string, string>);
      return 'ok';
    });
    const guarded = createGuardedPluginFetch({ dispatcher: agent });
    await guarded('https://api.example.test/a', { headers: { Authorization: 'Bearer t' } });
    expect(Object.keys(seen[0] ?? {}).map((k) => k.toLowerCase())).toContain('authorization');
  });

  it('refuses a Request as input', async () => {
    const guarded = createGuardedPluginFetch({ dispatcher: never });
    await expect(guarded(new Request('https://api.example.test/a', { method: 'POST', body: 'x' }))).rejects.toThrow(
      /Request/,
    );
  });

  it('refuses a redirect to a private address', async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    agent
      .get('https://api.example.test')
      .intercept({ path: '/a' })
      .reply(302, '', { headers: { location: 'http://169.254.169.254/' } });
    const guarded = createGuardedPluginFetch({ dispatcher: agent });
    await expect(guarded('https://api.example.test/a')).rejects.toMatchObject({ kind: 'blocked_address' });
  });

  it('still reaches a public host and follows a redirect to another public host', async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    agent
      .get('https://api.example.test')
      .intercept({ path: '/a' })
      .reply(302, '', { headers: { location: 'https://cdn.example.test/b' } });
    agent.get('https://cdn.example.test').intercept({ path: '/b' }).reply(200, 'ok');
    const guarded = createGuardedPluginFetch({ dispatcher: agent });
    const res = await guarded('https://api.example.test/a');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });
});
