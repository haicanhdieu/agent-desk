import { describe, expect, it, vi } from 'vitest';
import type { Db } from '@agentdesk/db';
import {
  PluginError,
  type CodePart,
  type ConnectionContext,
  type ConnectPart,
  type DirectoryPart,
  type ProviderManifest,
  type ProviderPackage,
  type ProviderRuntime,
} from '@agentdesk/plugin-sdk';
import { MemorySecretStore } from '../../src/secrets/memory-secret-store';
import {
  ConnectionUnavailableError,
  PodAccessInvalidError,
  PodEnvInvalidError,
  ProviderReauthRequiredError,
  ProviderUnavailableError,
  SkillBranchExistsError,
  SkillChangeRequestError,
  SkillConflictError,
  SkillNotFoundError,
  RepoFileError,
} from '../../src/providers/errors';
import { createPluginHost, displayValuesOf, type HostConnectionRow } from '../../src/providers/host';
import {
  connectSetupSecretName,
  connectionSecretName,
  connectionWebhookSecretName,
} from '../../src/providers/credential';
import { createProviderRegistry } from '../../src/providers/registry';
import { stubProviderPackage } from '../../src/providers/testing';
import { toProviderDto } from '../../src/providers/to-dto';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const CONN = '33333333-3333-4333-8333-333333333333';
const OTHER_CONN = '44444444-4444-4444-8444-444444444444';

const row = (over: Partial<HostConnectionRow> = {}): HostConnectionRow => ({
  id: CONN,
  orgId: ORG,
  provider: 'alpha',
  externalId: 'ext-1',
  config: { site: 'x' },
  status: 'active',
  capabilities: { code: true, board: true },
  ownerProjectId: null,
  ...over,
});

/** A Db stand-in that records the writes `withOrg` makes; the SQL itself is covered by the integration test. */
function fakeDb() {
  const updates: Record<string, unknown>[] = [];
  const tx = {
    execute: async () => undefined,
    update: () => ({
      set: (v: Record<string, unknown>) => {
        updates.push(v);
        return { where: async () => undefined };
      },
    }),
  };
  // Only `orm.transaction` is used by withOrg; the rest of Db is irrelevant to these tests.
  const db = { orm: { transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) } } as unknown as Db;
  return { db, updates };
}

function setup(
  runtime: Partial<ProviderRuntime> = {},
  secrets = new MemorySecretStore(),
  offers: { directory?: boolean } = {},
) {
  const registry = createProviderRegistry({
    enabled: ['alpha-code', 'alpha-board'],
    packages: [stubProviderPackage({ id: 'alpha', runtime, offers })],
    deps: () => ({
      config: {},
      fetch: globalThis.fetch,
      now: () => new Date(),
      publicOrigin: 'http://localhost',
      log: { warn: () => undefined },
    }),
    log: { warn: () => undefined },
  });
  const { db, updates } = fakeDb();
  const host = createPluginHost({
    db,
    secrets,
    registry,
    clock: { now: () => new Date('2026-01-01T00:00:00Z') },
    log: { warn: () => undefined },
  });
  return { host, secrets, updates };
}

const codePart = (over: Partial<CodePart>): CodePart => {
  // Tests only exercise the methods they name; the rest of the part is never called.
  return over as CodePart;
};

describe('plugin host bind', () => {
  it("bind passes only the bound connection's credential and never reads another secret name", async () => {
    const secrets = new MemorySecretStore();
    await secrets.put(connectionSecretName(ORG, CONN), { token: 'mine' });
    await secrets.put(connectionSecretName(ORG, OTHER_CONN), { token: 'theirs' });
    await secrets.put(connectionSecretName(OTHER_ORG, CONN), { token: 'other-org' });
    const get = vi.spyOn(secrets, 'get');
    const seen: ConnectionContext[] = [];
    const { host } = setup({ code: codePart({ listRepos: async (ctx) => (seen.push(ctx), []) }) }, secrets);
    const bound = await host.bind(row());
    await bound.code().listRepos();
    await bound.code().listRepos();
    expect(seen[0]).toEqual({
      connectionId: CONN,
      externalId: 'ext-1',
      config: { site: 'x' },
      credential: { token: 'mine' },
    });
    expect(get.mock.calls.map((c) => c[0])).toEqual([connectionSecretName(ORG, CONN)]);
  });

  it('bind with credential:false never reads the SecretStore and gives the plugin an empty credential (R1-7)', async () => {
    const secrets = new MemorySecretStore();
    await secrets.put(connectionSecretName(ORG, CONN), { token: 'mine' });
    const get = vi.spyOn(secrets, 'get');
    const seen: ConnectionContext[] = [];
    const { host } = setup({ code: codePart({ listRepos: async (ctx) => (seen.push(ctx), []) }) }, secrets);
    await (await host.bind(row(), { credential: false })).code().listRepos();
    expect(get).not.toHaveBeenCalled();
    expect(seen[0]?.credential).toEqual({});
  });

  it('a connection with no secret binds an empty credential', async () => {
    const seen: ConnectionContext[] = [];
    const { host } = setup({ code: codePart({ listRepos: async (ctx) => (seen.push(ctx), []) }) });
    await (await host.bind(row())).code().listRepos();
    expect(seen[0]?.credential).toEqual({});
  });

  it('code() on a provider without code throws ConnectionUnavailableError', async () => {
    const { host } = setup({});
    const bound = await host.bind(row());
    expect(() => bound.code()).toThrow(ConnectionUnavailableError);
    expect(() => bound.board()).toThrow(ConnectionUnavailableError);
  });

  it('boardPodEnv gives what the board plugin hands the pod from the bound credential only (#532)', async () => {
    const secrets = new MemorySecretStore();
    await secrets.put(connectionSecretName(ORG, CONN), { token: 'mine' });
    await secrets.put(connectionSecretName(ORG, OTHER_CONN), { token: 'theirs' });
    const board = { podEnv: (ctx: ConnectionContext) => ({ BOARD_TOKEN: ctx.credential.token ?? '' }) };
    const { host } = setup({ board: board as unknown as ProviderRuntime['board'] }, secrets);
    const bound = await host.bind(row());
    expect(await bound.boardPodEnv()).toEqual({ BOARD_TOKEN: 'mine' });
  });

  it('boardPodEnv is empty for a board plugin that hands the pod nothing, and for a connection with no board', async () => {
    const withBoard = setup({ board: {} as unknown as ProviderRuntime['board'] });
    expect(await (await withBoard.host.bind(row())).boardPodEnv()).toEqual({});
    const none = setup({});
    expect(await (await none.host.bind(row())).boardPodEnv()).toEqual({});
  });

  it('boardPodEnv refuses a variable name that is not upper-case letters, digits and underscores', async () => {
    const board = { podEnv: () => ({ 'bad name': 'value-123456' }) };
    const { host } = setup({ board: board as unknown as ProviderRuntime['board'] });
    const err = await host
      .bind(row())
      .then((b) => b.boardPodEnv())
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PodEnvInvalidError);
    expect(err).not.toBeInstanceOf(ConnectionUnavailableError);
    expect((err as Error).message).not.toContain('value-123456');
  });

  it('boardPodEnv turns a plugin failure like any other part call: reauth marks the row revoked', async () => {
    const board = {
      podEnv: () => {
        throw new PluginError('reauth');
      },
    };
    const { host, updates } = setup({ board: board as unknown as ProviderRuntime['board'] });
    const bound = await host.bind(row());
    await expect(bound.boardPodEnv()).rejects.toBeInstanceOf(ProviderReauthRequiredError);
    expect(updates).toEqual([{ status: 'revoked' }]);
  });

  const RUN = { repoPath: 'o/r', ticketRef: '7', boardPath: null };
  const VALID_ACCESS = {
    credentials: [{ id: 'main', value: 'secret-value-1' }],
    routes: [
      {
        credentialId: 'main',
        hosts: ['api.example.com'],
        methods: ['GET'],
        paths: ['/repos/{repoPath}/**'],
        attach: { kind: 'header', name: 'Authorization', prefix: 'Bearer' },
      },
    ],
    env: [{ name: 'TOKEN', credentialId: 'main' }],
  };

  it('codePodAccess collects and parses what the code plugin declares, with the workspace token', async () => {
    const seen: unknown[] = [];
    const code = {
      podAccess: async (ctx: ConnectionContext, i: unknown) => {
        seen.push(i, ctx.credential.token);
        return VALID_ACCESS;
      },
    };
    const secrets = new MemorySecretStore();
    await secrets.put(connectionSecretName(ORG, CONN), { token: 'mine' });
    const { host } = setup({ code: code as unknown as CodePart }, secrets);
    const got = await (await host.bind(row())).codePodAccess({ run: RUN, workspaceToken: 'ws-1' });
    expect(got?.credentials).toEqual(VALID_ACCESS.credentials);
    expect(got?.routes[0]?.methods).toEqual(['GET']);
    expect(seen).toEqual([{ run: RUN, workspaceToken: 'ws-1' }, 'mine']);
  });

  it('boardPodAccess collects and parses what the board plugin declares', async () => {
    const board = { podAccess: async () => VALID_ACCESS };
    const { host } = setup({ board: board as unknown as ProviderRuntime['board'] });
    const got = await (await host.bind(row())).boardPodAccess({ run: RUN });
    expect(got?.env).toEqual(VALID_ACCESS.env);
  });

  it('podAccess is null for a part that declares none, a missing part, and boardPodEnv keeps working', async () => {
    const board = { podEnv: () => ({ BOARD_TOKEN: 'v' }) };
    const { host } = setup({ board: board as unknown as ProviderRuntime['board'], code: codePart({}) });
    const bound = await host.bind(row());
    expect(await bound.boardPodAccess({ run: RUN })).toBeNull();
    expect(await bound.codePodAccess({ run: RUN, workspaceToken: 'w' })).toBeNull();
    expect(await bound.boardPodEnv()).toEqual({ BOARD_TOKEN: 'v' });
    const none = await setup({}).host.bind(row());
    expect(await none.boardPodAccess({ run: RUN })).toBeNull();
  });

  it('declaresCodePodAccess and declaresBoardPodAccess report the capability, whatever the answer for a run', async () => {
    const withBoth = setup({
      board: { podAccess: async () => null } as unknown as ProviderRuntime['board'],
      code: { podAccess: async () => null } as unknown as CodePart,
    }).host;
    const yes = await withBoth.bind(row());
    expect([yes.declaresCodePodAccess(), yes.declaresBoardPodAccess()]).toEqual([true, true]);
    const no = await setup({
      board: { podEnv: () => ({}) } as unknown as ProviderRuntime['board'],
      code: codePart({}),
    }).host.bind(row());
    expect([no.declaresCodePodAccess(), no.declaresBoardPodAccess()]).toEqual([false, false]);
  });

  it('podAccess with an unknown attach kind throws PodAccessInvalidError without the value', async () => {
    const bad = {
      ...VALID_ACCESS,
      routes: [{ ...VALID_ACCESS.routes[0], attach: { kind: 'cookie', name: 'x' } }],
    };
    const board = { podAccess: async () => bad };
    const { host } = setup({ board: board as unknown as ProviderRuntime['board'] });
    const err = await (await host.bind(row())).boardPodAccess({ run: RUN }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PodAccessInvalidError);
    expect((err as Error).message).not.toContain('secret-value-1');
  });

  it('podAccess turns a plugin failure like any other part call: reauth marks the row revoked', async () => {
    const code = {
      podAccess: async () => {
        throw new PluginError('reauth');
      },
    };
    const { host, updates } = setup({ code: code as unknown as CodePart });
    const bound = await host.bind(row());
    await expect(bound.codePodAccess({ run: RUN, workspaceToken: 'w' })).rejects.toBeInstanceOf(
      ProviderReauthRequiredError,
    );
    expect(updates).toEqual([{ status: 'revoked' }]);
  });

  it('a connection of a provider that is not installed binds with no provider and refuses code()', async () => {
    const { host } = setup({ code: codePart({}) });
    const bound = await host.bind(row({ provider: 'gone' }));
    expect(bound.provider).toBeNull();
    expect(() => bound.code()).toThrow(ConnectionUnavailableError);
    expect(await bound.check()).toBe('unavailable');
  });

  it('check returns what the plugin answers', async () => {
    const { host } = setup({
      connect: {
        startConnect: async () => ({ url: 'x' }),
        completeConnect: async () => {
          throw new Error('unused');
        },
        checkConnection: async () => 'reauth',
      },
    });
    expect(await (await host.bind(row())).check()).toBe('reauth');
  });

  const connectWith = (over: Partial<ConnectPart>): ConnectPart => ({
    startConnect: async () => ({ url: 'x' }),
    completeConnect: async () => {
      throw new Error('unused');
    },
    checkConnection: async () => 'ok',
    ...over,
  });

  it('confirmMethod passes the method and the bound credential to the plugin', async () => {
    const secrets = new MemorySecretStore();
    await secrets.put(connectionSecretName(ORG, CONN), { token: 'mine' });
    const seen: [ConnectionContext, string][] = [];
    const { host } = setup(
      { connect: connectWith({ confirmMethod: async (ctx, m) => (seen.push([ctx, m]), m === 'token') }) },
      secrets,
    );
    const bound = await host.bind(row());
    expect(await bound.confirmMethod('token')).toBe(true);
    expect(await bound.confirmMethod('app')).toBe(false);
    expect(seen[0]?.[0].credential).toEqual({ token: 'mine' });
  });

  it('confirmMethod is false when the plugin has none, is not installed, or throws a PluginError', async () => {
    const plain = setup({ connect: connectWith({}) }).host;
    expect(await (await plain.bind(row())).confirmMethod('app')).toBe(false);
    expect(await (await plain.bind(row({ provider: 'gone' }))).confirmMethod('app')).toBe(false);
    const failing = setup({
      connect: connectWith({
        confirmMethod: async () => {
          throw new PluginError('reauth');
        },
      }),
    }).host;
    expect(await (await failing.bind(row())).confirmMethod('app')).toBe(false);
  });
});

describe('plugin host directory', () => {
  const user = { providerUserId: 'u1', login: 'u1', displayName: 'User One' };
  const directoryPart = (over: Partial<DirectoryPart>): DirectoryPart => ({
    listUsers: async () => [],
    lookupUser: async () => null,
    ...over,
  });

  it("directory() hands the plugin the bound connection's credential and returns its users", async () => {
    const secrets = new MemorySecretStore();
    await secrets.put(connectionSecretName(ORG, CONN), { token: 'mine' });
    const seen: ConnectionContext[] = [];
    const { host } = setup(
      {
        directory: directoryPart({
          listUsers: async (ctx, input) => (seen.push(ctx), input.scope === 'a/b' ? [user] : []),
          lookupUser: async (ctx, input) => (seen.push(ctx), input.ref === 'u1' ? user : null),
        }),
      },
      secrets,
      { directory: true },
    );
    const directory = (await host.bind(row())).directory();
    expect(await directory?.listUsers({ scope: 'a/b', search: 'u', limit: 5 })).toEqual([user]);
    expect(await directory?.lookupUser({ ref: 'u1' })).toEqual(user);
    expect(await directory?.lookupUser({ ref: 'nobody' })).toBeNull();
    expect(seen[0]?.credential).toEqual({ token: 'mine' });
    expect(seen[0]?.connectionId).toBe(CONN);
  });

  it('directory() is null when the plugin offers none', async () => {
    const { host } = setup({ directory: directoryPart({}) });
    expect((await host.bind(row())).directory()).toBeNull();
    const { host: bare } = setup({}, new MemorySecretStore(), { directory: true });
    expect((await bare.bind(row())).directory()).toBeNull();
  });

  it('directory() is null for a provider that is not installed', async () => {
    const { host } = setup({ directory: directoryPart({}) }, new MemorySecretStore(), { directory: true });
    expect((await host.bind(row({ provider: 'gone' }))).directory()).toBeNull();
  });

  it('a refused credential marks the row revoked and throws ProviderReauthRequiredError', async () => {
    const { host, updates } = setup(
      {
        directory: directoryPart({
          listUsers: async () => {
            throw new PluginError('reauth');
          },
        }),
      },
      new MemorySecretStore(),
      { directory: true },
    );
    const directory = (await host.bind(row())).directory();
    await expect(directory?.listUsers({ scope: 'a/b', limit: 5 })).rejects.toBeInstanceOf(ProviderReauthRequiredError);
    expect(updates).toEqual([{ status: 'revoked' }]);
  });

  it('an unavailable provider throws ProviderUnavailableError', async () => {
    const { host } = setup(
      {
        directory: directoryPart({
          lookupUser: async () => {
            throw new PluginError('unavailable');
          },
        }),
      },
      new MemorySecretStore(),
      { directory: true },
    );
    const directory = (await host.bind(row())).directory();
    await expect(directory?.lookupUser({ ref: 'u1' })).rejects.toBeInstanceOf(ProviderUnavailableError);
  });
});

describe('plugin host error mapping', () => {
  const failing = (e: PluginError) =>
    setup({
      code: codePart({
        listRepos: async () => {
          throw e;
        },
        writeSkill: async () => {
          throw e;
        },
        readRepoFile: async () => {
          throw e;
        },
      }),
    });
  const target = { repoPath: 'a/b' };

  it('reauth marks the row revoked and throws ProviderReauthRequiredError', async () => {
    const { host, updates } = failing(new PluginError('reauth'));
    const bound = await host.bind(row());
    await expect(bound.code().listRepos()).rejects.toBeInstanceOf(ProviderReauthRequiredError);
    expect(updates).toEqual([{ status: 'revoked' }]);
  });

  it('unavailable and rate_limited throw ProviderUnavailableError', async () => {
    const a = await failing(new PluginError('unavailable', { upstreamStatus: 503 })).host.bind(row());
    await expect(a.code().listRepos()).rejects.toMatchObject({ rateLimited: false, upstreamStatus: 503 });
    const b = await failing(new PluginError('rate_limited')).host.bind(row());
    const err = await b
      .code()
      .listRepos()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderUnavailableError);
    expect(err).toMatchObject({ rateLimited: true });
  });

  it('skill_branch_exists maps to SkillBranchExistsError', async () => {
    const bound = await failing(new PluginError('conflict', { reason: 'skill_branch_exists' })).host.bind(row());
    await expect(bound.code().writeSkill(target, { name: 'deploy', body: 'b', message: 'm' })).rejects.toBeInstanceOf(
      SkillBranchExistsError,
    );
  });

  it('skill change request reasons map to SkillChangeRequestError with the stage', async () => {
    for (const [reason, stage] of [
      ['skill_cr_branch', 'branch'],
      ['skill_cr_commit', 'commit'],
      ['skill_cr_change_request', 'change_request'],
      ['skill_cr_permission', 'permission'],
    ] as const) {
      const bound = await failing(new PluginError('unavailable', { reason })).host.bind(row());
      const err = await bound
        .code()
        .writeSkill(target, { name: 'deploy', body: 'b', message: 'm' })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SkillChangeRequestError);
      expect(err).toMatchObject({ stage });
    }
  });

  it('not found, conflict and unreadable file map to the skill and repo errors', async () => {
    const nf = await failing(new PluginError('not_found', { reason: 'skill_not_found' })).host.bind(row());
    await expect(nf.code().writeSkill(target, { name: 'deploy', body: 'b', message: 'm' })).rejects.toBeInstanceOf(
      SkillNotFoundError,
    );
    const cf = await failing(new PluginError('conflict')).host.bind(row());
    await expect(cf.code().writeSkill(target, { name: 'deploy', body: 'b', message: 'm' })).rejects.toBeInstanceOf(
      SkillConflictError,
    );
    const rf = await failing(new PluginError('unavailable', { reason: 'repo_file_unreadable' })).host.bind(row());
    await expect(rf.code().readRepoFile(target, 'x')).rejects.toBeInstanceOf(RepoFileError);
  });

  it('an error that is not a PluginError passes through untouched', async () => {
    const boom = new Error('boom');
    const { host, updates } = setup({
      code: codePart({
        listRepos: async () => {
          throw boom;
        },
      }),
    });
    await expect((await host.bind(row())).code().listRepos()).rejects.toBe(boom);
    expect(updates).toEqual([]);
  });
});

describe('plugin host credentials', () => {
  it('saveCredential and webhookSecret use the connection secret names only', async () => {
    const { host, secrets } = setup();
    expect(await host.webhookSecret(ORG, CONN)).toBeNull();
    await host.saveCredential(ORG, CONN, { token: 't' }, 'whsec');
    expect(await secrets.get(connectionSecretName(ORG, CONN))).toEqual({ token: 't' });
    expect(await host.webhookSecret(ORG, CONN)).toBe('whsec');
    await host.saveCredential(ORG, OTHER_CONN, { token: 'u' });
    expect(await host.webhookSecret(ORG, OTHER_CONN)).toBeNull();
  });

  it('putConnectSetup then readConnectSetup returns the values; deleteConnectSetup removes them', async () => {
    const { host, secrets } = setup();
    const P = '55555555-5555-4555-8555-555555555555';
    expect(await host.readConnectSetup(ORG, P, 'alpha')).toBeNull();
    await host.putConnectSetup(ORG, P, 'alpha', { appId: '1', privateKey: 'pem' });
    expect(await secrets.get(connectSetupSecretName(ORG, P, 'alpha'))).toEqual({ appId: '1', privateKey: 'pem' });
    expect(await host.readConnectSetup(ORG, P, 'alpha')).toEqual({ appId: '1', privateKey: 'pem' });
    expect(await host.readConnectSetup(OTHER_ORG, P, 'alpha')).toBeNull();
    await host.deleteConnectSetup(ORG, P, 'alpha');
    expect(await host.readConnectSetup(ORG, P, 'alpha')).toBeNull();
  });

  it('setWebhookSecret stores the secret under the webhook secret name only and replaces an older one', async () => {
    const { host, secrets } = setup();
    await host.setWebhookSecret(ORG, CONN, 'first-secret-123456');
    expect(await secrets.get(connectionWebhookSecretName(ORG, CONN))).toEqual({ secret: 'first-secret-123456' });
    await host.setWebhookSecret(ORG, CONN, 'second-secret-12345');
    expect(await host.webhookSecret(ORG, CONN)).toBe('second-secret-12345');
    expect(await host.webhookSecret(ORG, OTHER_CONN)).toBeNull();
    expect(await host.webhookSecret(OTHER_ORG, CONN)).toBeNull();
    expect(await secrets.get(connectionSecretName(ORG, CONN))).toBeNull();
  });

  it('deleteConnectionSecrets removes both Secrets', async () => {
    const { host, secrets } = setup();
    await host.saveCredential(ORG, CONN, { token: 't' }, 'whsec');
    await host.saveCredential(ORG, OTHER_CONN, { token: 'u' }, 'other');
    await host.deleteConnectionSecrets(ORG, CONN);
    expect(await secrets.get(connectionSecretName(ORG, CONN))).toBeNull();
    expect(await secrets.get(connectionWebhookSecretName(ORG, CONN))).toBeNull();
    expect(await host.webhookSecret(ORG, OTHER_CONN)).toBe('other');
  });
});

describe('plugin host webhookSetupOf', () => {
  const ORIGIN = 'https://agentdesk.test';
  function withSetup(webhookSetup: ProviderManifest['webhookSetup']) {
    const base = stubProviderPackage({ id: 'alpha' });
    const pkg: ProviderPackage = { ...base, manifest: { ...base.manifest, webhookSetup } };
    const registry = createProviderRegistry({
      enabled: ['alpha-code', 'alpha-board'],
      packages: [pkg],
      deps: () => ({
        config: {},
        fetch: globalThis.fetch,
        now: () => new Date(),
        publicOrigin: ORIGIN,
        log: { warn: () => undefined },
      }),
      log: { warn: () => undefined },
    });
    return createPluginHost({
      db: fakeDb().db,
      secrets: new MemorySecretStore(),
      registry,
      clock: { now: () => new Date('2026-01-01T00:00:00Z') },
      log: { warn: () => undefined },
    });
  }

  it('puts the Webhook URL first, built from the origin and the intake path, then the plugin values', () => {
    const host = withSetup({
      values: [{ label: 'Content type', value: 'application/json' }],
      steps: ['Open the repository settings.'],
      usesSecret: true,
    });
    expect(host.webhookSetupOf('alpha', ORIGIN, ORG, CONN)).toEqual({
      values: [
        { label: 'Webhook URL', value: `${ORIGIN}/webhooks/alpha/${ORG}/${CONN}` },
        { label: 'Content type', value: 'application/json' },
      ],
      steps: ['Open the repository settings.'],
      usesSecret: true,
    });
  });

  it('keeps usesSecret false (a provider that signs with no stored secret) and gives no steps as an empty list', () => {
    const host = withSetup({ values: [], usesSecret: false });
    expect(host.webhookSetupOf('alpha', ORIGIN, ORG, CONN)).toEqual({
      values: [{ label: 'Webhook URL', value: `${ORIGIN}/webhooks/alpha/${ORG}/${CONN}` }],
      steps: [],
      usesSecret: false,
    });
  });

  it('copies issuedSecret', () => {
    const issuedSecret = {
      label: 'Signing token',
      help: 'Copy it.',
      pattern: '^whsec_',
      invalid: 'Starts with whsec_.',
    };
    const host = withSetup({ values: [], usesSecret: true, issuedSecret });
    expect(host.webhookSetupOf('alpha', ORIGIN, ORG, CONN)?.issuedSecret).toEqual(issuedSecret);
  });

  it('has no issuedSecret property when the manifest declares none', () => {
    const host = withSetup({ values: [], usesSecret: true });
    expect(host.webhookSetupOf('alpha', ORIGIN, ORG, CONN)).not.toHaveProperty('issuedSecret');
  });

  it('is null for a plugin without webhookSetup and for a provider that is not installed', () => {
    const host = withSetup(undefined);
    expect(host.webhookSetupOf('alpha', ORIGIN, ORG, CONN)).toBeNull();
    expect(host.webhookSetupOf('missing', ORIGIN, ORG, CONN)).toBeNull();
  });
});

describe('toProviderDto webhookSetup', () => {
  function provider(webhookSetup: ProviderManifest['webhookSetup']) {
    const base = stubProviderPackage({ id: 'alpha' });
    const pkg: ProviderPackage = { ...base, manifest: { ...base.manifest, webhookSetup } };
    const registry = createProviderRegistry({
      enabled: ['alpha-code', 'alpha-board'],
      packages: [pkg],
      deps: () => ({
        config: {},
        fetch: globalThis.fetch,
        now: () => new Date(),
        publicOrigin: 'http://localhost',
        log: { warn: () => undefined },
      }),
      log: { warn: () => undefined },
    });
    const found = registry.get('alpha');
    if (!found) throw new Error('alpha not installed');
    return found;
  }

  it('maps the manifest webhookSetup, with no steps as an empty list', () => {
    const dto = toProviderDto(provider({ values: [{ label: 'Events', value: 'Issue comments' }], usesSecret: true }));
    expect(dto.webhookSetup).toEqual({
      values: [{ label: 'Events', value: 'Issue comments' }],
      steps: [],
      usesSecret: true,
    });
  });

  it('copies issuedSecret', () => {
    const issuedSecret = {
      label: 'Signing token',
      help: 'Copy it.',
      pattern: '^whsec_',
      invalid: 'Starts with whsec_.',
    };
    const dto = toProviderDto(provider({ values: [], usesSecret: true, issuedSecret }));
    expect(dto.webhookSetup?.issuedSecret).toEqual(issuedSecret);
  });

  it('has no issuedSecret property when the manifest declares none', () => {
    const dto = toProviderDto(provider({ values: [], usesSecret: true }));
    expect(dto.webhookSetup).not.toHaveProperty('issuedSecret');
  });

  it('is null when the manifest declares none', () => {
    expect(toProviderDto(provider(undefined)).webhookSetup).toBeNull();
  });
});

describe('displayValuesOf', () => {
  it('returns [] for a missing or malformed key', () => {
    expect(displayValuesOf({})).toEqual([]);
    expect(displayValuesOf({ displayValues: 'x' })).toEqual([]);
    expect(displayValuesOf({ displayValues: [{ label: 'App ID' }] })).toEqual([]);
    expect(displayValuesOf({ displayValues: [{ label: 'a', value: 1 }] })).toEqual([]);
  });

  it('returns the label and value pairs', () => {
    expect(displayValuesOf({ displayValues: [{ label: 'App ID', value: '123' }] })).toEqual([
      { label: 'App ID', value: '123' },
    ]);
  });
});
