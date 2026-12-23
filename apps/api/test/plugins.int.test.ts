import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentRegistry, PluginHost } from '@agentdesk/core';
import { FakeStore } from '@agentdesk/plugin-fake-scm/dev';
import type { AvailablePluginsDto, PluginsDto } from '@agentdesk/contracts';
import { CONFIG, type Config } from '../src/config/config.module';
import { PLUGIN_HOST } from '../src/providers/plugin-host.module';
import { createTestApp, type TestApp } from './helpers/app';
import { AGENT_REGISTRY } from '../src/plugins/plugins.service';
import { createOrg, inviteAndLogin } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { freshStateDir, installFake, makeProject } from './helpers/fixtures';

const SETTINGS_PATH = '.claude/settings.json';
const SECRET_TEXT = 'SECRET_REPO_TEXT_DO_NOT_LOG';

let t: TestApp;
let aliceOrgId: string;
let alice: string;
let bob: string;
let connectionId: string;
let store: FakeStore;
/** Repo paths whose settings read fails, with the error to throw. */
const failing = new Map<string, Error>();
/** The repo file reads the fake code part received: path and the connection it was bound to. */
let reads: Array<{ repoPath: string; path: string; externalId: string }> = [];

type FakeCode = NonNullable<ReturnType<NonNullable<ReturnType<PluginHost['registry']['get']>>['runtime']>['code']>;
let patchedCode: FakeCode | undefined;
let originalRead: FakeCode['readRepoFile'] | undefined;

/** The fake code part with `readRepoFile` recorded, and failing for the repos listed in `failing`. */
function spyReads(host: PluginHost): void {
  const code = host.registry.get('fake')?.runtime().code;
  if (!code) throw new Error('the fake plugin has no code part');
  const real = code.readRepoFile.bind(code);
  patchedCode = code;
  originalRead = code.readRepoFile;
  code.readRepoFile = (ctx, target, path) => {
    reads.push({ repoPath: target.repoPath, path, externalId: ctx.externalId });
    const err = failing.get(target.repoPath);
    if (err) return Promise.reject(err);
    return real(ctx, target, path);
  };
}

beforeAll(async () => {
  const dir = freshStateDir();
  store = new FakeStore(dir);
  // The fake plugin reads its state dir from the process environment.
  process.env.FAKE_STATE_DIR = dir;
  t = await createTestApp({ env: { FAKE_STATE_DIR: dir }, wideFakeRepos: true });
  spyReads(t.app.get<PluginHost>(PLUGIN_HOST));
  const aliceOrg = (await createOrg(t, 'Alice', 'alice')).id;
  const bobOrg = (await createOrg(t, 'Bob', 'bob')).id;
  aliceOrgId = aliceOrg;
  alice = await inviteAndLogin(t, aliceOrg, 'alice', 'owner', { type: 'org' });
  bob = await inviteAndLogin(t, bobOrg, 'bob', 'owner', { type: 'org' });
  connectionId = await installFake(t, alice);
});
afterAll(async () => {
  if (patchedCode && originalRead) patchedCode.readRepoFile = originalRead;
  await t.close();
});

const plugins = (projectId: string, cookie = alice) =>
  t.app.inject({ method: 'GET', url: `/api/projects/${projectId}/plugins`, headers: cookie ? { cookie } : {} });

async function projectWith(settings: string | null): Promise<{ projectId: string; repoPath: string }> {
  const p = await makeProject(t, alice, connectionId);
  if (settings !== null) await store.writeRepoFile(p.repoPath, SETTINGS_PATH, settings);
  return p;
}

describe('plugins panel', () => {
  it('lists will_install and blocked plugins from the repo settings, sorted by store then plugin', async () => {
    const { projectId } = await projectWith(
      JSON.stringify({
        enabledPlugins: {
          'superpowers@claude-plugins-official': true,
          'off@claude-plugins-official': false,
          'foo@evil-store': true,
          'Bad Id@claude-plugins-official': true,
        },
      }),
    );
    const res = await plugins(projectId);
    expect(res.statusCode).toBe(200);
    expect(expectContract('setup.plugins', res) as PluginsDto).toEqual({
      approvedStores: ['anthropic-plugin-directory', 'claude-plugins-official'],
      plugins: [
        {
          id: 'superpowers@claude-plugins-official',
          name: 'superpowers',
          store: 'claude-plugins-official',
          state: 'will_install',
        },
        { id: 'foo@evil-store', name: 'foo', store: 'evil-store', state: 'blocked' },
      ],
      settingsError: null,
    });
  });

  it('plugins list reads .claude/settings.json through the code plugin', async () => {
    const { projectId, repoPath } = await projectWith('{"enabledPlugins":{"a@claude-plugins-official":true}}');
    reads = [];
    expect((await plugins(projectId)).statusCode).toBe(200);
    expect(reads).toEqual([{ repoPath, path: SETTINGS_PATH, externalId: expect.any(String) }]);
  });

  it('a repo without a settings file is an empty list, not an error', async () => {
    const { projectId } = await projectWith(null);
    expect(expectContract('setup.plugins', await plugins(projectId))).toEqual({
      approvedStores: ['anthropic-plugin-directory', 'claude-plugins-official'],
      plugins: [],
      settingsError: null,
    });
  });

  it('invalid JSON settings is an empty list with no error (the runner ignores it too)', async () => {
    const { projectId } = await projectWith('{ not json');
    expect(expectContract('setup.plugins', await plugins(projectId))).toMatchObject({
      plugins: [],
      settingsError: null,
    });
  });

  it('a plugin error is settingsError "unreadable" with 200, logged by name only', async () => {
    const { projectId, repoPath } = await projectWith(null);
    failing.set(repoPath, Object.assign(new Error(`boom ${SECRET_TEXT}`), { name: 'RepoFileError' }));
    const logged: string[] = [];
    const spies = (['error', 'warn', 'log'] as const).map((m) =>
      vi
        .spyOn(Logger.prototype, m)
        .mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' '))),
    );
    try {
      const res = await plugins(projectId);
      expect(res.statusCode).toBe(200);
      expect(expectContract('setup.plugins', res)).toEqual({
        approvedStores: ['anthropic-plugin-directory', 'claude-plugins-official'],
        plugins: [],
        settingsError: 'unreadable',
      });
    } finally {
      spies.forEach((s) => s.mockRestore());
      failing.delete(repoPath);
    }
    expect(logged.join('\n')).toContain('RepoFileError');
    expect(logged.join('\n')).not.toContain(SECRET_TEXT);
  });

  it('any member of the org can read; another org gets 404; no session gets 401', async () => {
    const { projectId } = await projectWith('{"enabledPlugins":{"a@claude-plugins-official":true}}');
    expect((await plugins(projectId, bob)).statusCode).toBe(404);
    expect((await plugins(randomUUID())).statusCode).toBe(404);
    const anon = await plugins(projectId, '');
    expect(anon.statusCode).toBe(401);
    expect(anon.headers['content-type']).toContain('application/problem+json');
  });
});

describe('runsRefused on the connectors a project can pick from', () => {
  const available = () =>
    t.app.inject({ method: 'GET', url: `/api/orgs/${aliceOrgId}/available-plugins`, headers: { cookie: alice } });

  /** The fake connector's methods as the wizard list shows them, with the deployment settings given. */
  async function refusedFlags(settings: Partial<Config>): Promise<Record<string, boolean>> {
    const config = t.app.get<Config>(CONFIG);
    const before = { ...config };
    Object.assign(config, settings);
    try {
      const dto = expectContract('orgPlugins.available', await available()) as AvailablePluginsDto;
      const fake = dto.connectors.find((c) => c.id === 'fake');
      return Object.fromEntries((fake?.connect ?? []).map((m) => [m.id, m.runsRefused]));
    } finally {
      Object.assign(config, before);
    }
  }

  it('flags the person-token method in production with the broker on and no opt-in, and no other method', async () => {
    expect(
      await refusedFlags({ NODE_ENV: 'production', RUN_CREDENTIAL_BROKER: 'on', RUN_ALLOW_PERSON_TOKENS: false }),
    ).toEqual({ app: false, token: true });
  });

  it('flags nothing with the opt-in or outside production', async () => {
    expect(
      await refusedFlags({ NODE_ENV: 'production', RUN_CREDENTIAL_BROKER: 'on', RUN_ALLOW_PERSON_TOKENS: true }),
    ).toEqual({ app: false, token: false });
    expect(
      await refusedFlags({ NODE_ENV: 'test', RUN_CREDENTIAL_BROKER: 'on', RUN_ALLOW_PERSON_TOKENS: false }),
    ).toEqual({
      app: false,
      token: false,
    });
  });
});

describe('runsRefused on agent sign-in types', () => {
  const available = () =>
    t.app.inject({ method: 'GET', url: `/api/orgs/${aliceOrgId}/available-plugins`, headers: { cookie: alice } });
  const PRODUCTION = {
    NODE_ENV: 'production',
    RUN_CREDENTIAL_BROKER: 'on',
    RUN_ALLOW_UNVERIFIED_SIGNIN: false,
  } as const;

  /** Each agent's sign-in types as the wizard lists them, with the deployment settings given. */
  async function refused(settings: Partial<Config>): Promise<Record<string, boolean>> {
    const config = t.app.get<Config>(CONFIG);
    const before = { ...config };
    Object.assign(config, settings);
    try {
      const dto = expectContract('orgPlugins.available', await available()) as AvailablePluginsDto;
      return Object.fromEntries(
        dto.agents.flatMap((a) => a.capabilities.credentialTypes.map((c) => [`${a.id}.${c.type}`, c.runsRefused])),
      );
    } finally {
      Object.assign(config, before);
    }
  }

  /** Stands for an agent plugin whose sign-in file the broker is not yet verified to serve. */
  async function withUnverifiedCodex<T>(work: () => Promise<T>): Promise<T> {
    const registry = t.app.get<AgentRegistry>(AGENT_REGISTRY);
    const packages = registry.list().map((p) =>
      p.manifest.id !== 'codex'
        ? p
        : {
            ...p,
            manifest: {
              ...p.manifest,
              capabilities: {
                ...p.manifest.capabilities,
                credentialTypes: p.manifest.capabilities.credentialTypes.map((c) =>
                  c.signInFile === true ? { ...c, brokerVerified: false } : c,
                ),
              },
            },
          },
    );
    const spy = vi.spyOn(registry, 'list').mockReturnValue(packages);
    try {
      return await work();
    } finally {
      spy.mockRestore();
    }
  }

  it('refuses an unverified sign-in file in production, and no other type', async () => {
    const flags = await withUnverifiedCodex(() => refused(PRODUCTION));
    expect(flags['codex.auth_json']).toBe(true);
    expect(Object.entries(flags).filter(([, v]) => v)).toEqual([['codex.auth_json', true]]);
  });

  it('refuses nothing with the opt-in, outside production or for the verified builtin types', async () => {
    const optIn = await withUnverifiedCodex(() => refused({ ...PRODUCTION, RUN_ALLOW_UNVERIFIED_SIGNIN: true }));
    const dev = await withUnverifiedCodex(() => refused({ ...PRODUCTION, NODE_ENV: 'test' }));
    for (const flags of [optIn, dev, await refused(PRODUCTION)]) {
      expect(flags['codex.auth_json']).toBe(false);
      expect(flags['opencode.auth_json']).toBe(false);
    }
  });
});
