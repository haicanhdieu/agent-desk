import { describe, expect, it, vi } from 'vitest';
import type { Db } from '@agentdesk/db';
import {
  PluginError,
  type CodePart,
  type ConnectionContext,
  type ConnectPart,
  type ProviderRuntime,
} from '@agentdesk/plugin-sdk';
import { MemorySecretStore } from '../../src/secrets/memory-secret-store';
import {
  ConnectionUnavailableError,
  ProviderReauthRequiredError,
  ProviderUnavailableError,
  SkillBranchExistsError,
  SkillChangeRequestError,
  SkillConflictError,
  SkillNotFoundError,
  RepoFileError,
} from '../../src/providers/errors';
import { createPluginHost, type HostConnectionRow } from '../../src/providers/host';
import { connectionSecretName } from '../../src/providers/credential';
import { createProviderRegistry } from '../../src/providers/registry';
import { stubProviderPackage } from '../../src/providers/testing';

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

function setup(runtime: Partial<ProviderRuntime> = {}, secrets = new MemorySecretStore()) {
  const registry = createProviderRegistry({
    enabled: ['alpha-code', 'alpha-board'],
    packages: [stubProviderPackage({ id: 'alpha', runtime })],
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

  it('registerWebhookTarget calls the plugin with the bound credential and returns its result', async () => {
    const secrets = new MemorySecretStore();
    await secrets.put(connectionSecretName(ORG, CONN), { token: 'mine' });
    const seen: { ctx: ConnectionContext; i: { url: string; secret: string; path: string } }[] = [];
    const { host } = setup(
      {
        connect: connectWith({
          registerWebhookTarget: async (ctx, i) => {
            seen.push({ ctx, i });
            return { status: 'skipped', reason: 'no_permission', scope: 'target' };
          },
        }),
      },
      secrets,
    );
    const bound = await host.bind(row());
    const out = await bound.registerWebhookTarget({ url: 'https://h.test/w', secret: 's3', path: 'a/b' });
    expect(out).toEqual({ status: 'skipped', reason: 'no_permission', scope: 'target' });
    expect(seen[0]?.ctx.credential).toEqual({ token: 'mine' });
    expect(seen[0]?.i).toEqual({ url: 'https://h.test/w', secret: 's3', path: 'a/b' });
  });

  it('registerWebhookTarget falls back to the deprecated registerWebhook as account scope', async () => {
    const calls: { url: string; secret: string }[] = [];
    const { host } = setup({
      connect: connectWith({
        registerWebhook: async (_ctx, i) => {
          calls.push(i);
        },
      }),
    });
    const out = await (await host.bind(row())).registerWebhookTarget({ url: 'u', secret: 's', path: 'a/b' });
    expect(out).toEqual({ status: 'registered', scope: 'account' });
    expect(calls).toEqual([{ url: 'u', secret: 's' }]);
  });

  it('registerWebhookTarget on a plugin that cannot register throws ConnectionUnavailableError', async () => {
    const { host } = setup({});
    const bound = await host.bind(row());
    await expect(bound.registerWebhookTarget({ url: 'u', secret: 's', path: 'a/b' })).rejects.toBeInstanceOf(
      ConnectionUnavailableError,
    );
  });

  it('registerWebhookTarget reauth marks the row revoked and throws ProviderReauthRequiredError', async () => {
    const { host, updates } = setup({
      connect: connectWith({
        registerWebhookTarget: async () => {
          throw new PluginError('reauth');
        },
      }),
    });
    const bound = await host.bind(row());
    await expect(bound.registerWebhookTarget({ url: 'u', secret: 's', path: 'a/b' })).rejects.toBeInstanceOf(
      ProviderReauthRequiredError,
    );
    expect(updates).toEqual([{ status: 'revoked' }]);
  });

  it('registerWebhookTarget passes a rate_limited PluginError through as ProviderUnavailableError', async () => {
    const { host } = setup({
      connect: connectWith({
        registerWebhookTarget: async () => {
          throw new PluginError('rate_limited');
        },
      }),
    });
    const err = await (
      await host.bind(row())
    )
      .registerWebhookTarget({ url: 'u', secret: 's', path: 'a/b' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderUnavailableError);
    expect(err).toMatchObject({ rateLimited: true });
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
});
