import { signInFileProblems } from '../src/testkit/agent';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  PluginError,
  type DirectoryPart,
  type PluginDeps,
  type PodAccess,
  type ProviderManifest,
  type ProviderPackage,
  type ProviderRuntime,
  type ProviderUser,
  type RunnerTool,
  type Ticket,
  type WebhookAdminPart,
} from '../src/index';
import { CONTRACT_VERSION } from '../src/version';
import {
  guideProblems,
  recordedTransport,
  runContractChecks,
  type ContractFixtures,
  type ContractReport,
} from '../src/testkit/index';

const SHA = 'a'.repeat(64);
const SECRET = 'tok_0123456789abcdef';

const manifest: ProviderManifest = {
  id: 'stub',
  contractVersion: '2.4.0',
  displayName: 'Stub',
  logo: null,
  changeRequestLabel: 'Pull request',
  connect: [
    {
      id: 'token',
      label: 'Token',
      description: 'Paste a token',
      kind: 'form',
      fields: [{ key: 'token', label: 'Token', type: 'secret' }],
      actsAsPerson: false,
    },
  ],
  intake: ['webhook'],
  offers: { code: true, board: true },
  secretShapes: ['tok_[0-9a-f]{16}'],
};

const ticket: Ticket = { ref: '1', kind: 'issue', title: 'T', url: 'https://x.test/1', labels: [], linkedRefs: [] };

interface Overrides {
  manifest?: ProviderManifest;
  getTicket?: () => Promise<unknown>;
  verifyWebhook?: (i: { rawBody: string; headers: Record<string, string> }) => Promise<'ok' | 'bad_signature'>;
  runnerTools?: RunnerTool[];
  directory?: DirectoryPart;
  webhookAdmin?: WebhookAdminPart;
  podEnv?: () => Record<string, string>;
  codePodAccess?: () => unknown;
  boardPodAccess?: () => unknown;
}

function stubPackage(o: Overrides = {}): ProviderPackage {
  return {
    manifest: o.manifest ?? manifest,
    config: z.object({}),
    create(deps: PluginDeps): ProviderRuntime {
      return {
        connect: {
          startConnect: () => Promise.resolve({ url: 'https://x.test/auth' }),
          completeConnect: () =>
            Promise.resolve({
              externalId: 'acct',
              accountName: 'Acct',
              capabilities: { code: true, board: true },
              config: {},
              credential: { token: SECRET },
              actingAs: null,
              manageUrl: null,
            }),
          checkConnection: () => Promise.resolve('ok'),
        },
        webhook: {
          verifyWebhook: o.verifyWebhook
            ? (i) => o.verifyWebhook!(i)
            : (i) => Promise.resolve(i.headers['x-sig'] === 'good' && i.rawBody === '{"a":1}' ? 'ok' : 'bad_signature'),
          parseWebhook: () =>
            Promise.resolve({
              side: 'board',
              event: {
                deliveryId: 'd',
                commentId: 'c',
                externalId: 'acct',
                path: 'b',
                ticketRef: '1',
                body: 'hi',
                author: 'a',
                authorTrusted: true,
                createdAt: '2026-01-01T00:00:00Z',
              },
            }),
        },
        board: {
          listBoards: () => Promise.resolve([{ path: 'b', name: 'B', openTickets: null }]),
          pollEvents: () => Promise.resolve({ kind: 'not_modified' }),
          getTicket: async () => {
            // Every method talks to the transport so error handling is exercised.
            const res = await deps.fetch('https://x.test/api/ticket').catch(() => {
              throw new PluginError('unavailable');
            });
            if (!res.ok) throw new PluginError('unavailable', { upstreamStatus: res.status });
            return (o.getTicket ? o.getTicket() : ticket) as Promise<Ticket>;
          },
          comment: () => Promise.resolve({ commentId: 'c' }),
          ...(o.podEnv ? { podEnv: o.podEnv } : {}),
          ...(o.boardPodAccess ? { podAccess: () => Promise.resolve(o.boardPodAccess!() as PodAccess | null) } : {}),
        },
        code: {
          listRepos: () =>
            Promise.resolve([{ repoPath: 'o/r', private: false, defaultBranch: 'main', updatedAt: null }]),
          mintWorkspaceToken: () => Promise.resolve({ token: SECRET, expiresAt: '2026-01-01T00:00:00Z' }),
          repoUrl: () => Promise.resolve('https://x.test/o/r.git'),
          fileUrlBase: () => Promise.resolve(null),
          gitCredentialUsername: () => 'x',
          cliTokenEnvName: () => 'STUB_TOKEN',
          cliName: () => 'stub',
          checkoutRef: () => 'main',
          commitIdentity: () => null,
          listSkills: () => Promise.resolve([]),
          readSkill: () => Promise.reject(new PluginError('not_found')),
          writeSkill: () => Promise.reject(new PluginError('unavailable')),
          deleteSkill: () => Promise.reject(new PluginError('unavailable')),
          listSkillLinks: () => Promise.resolve([]),
          createSkillLinks: () => Promise.reject(new PluginError('unavailable')),
          readRepoFile: () => Promise.resolve(null),
          changeRequestStates: () => Promise.resolve({ states: {}, unresolved: [] }),
          findChangeRequest: () => Promise.resolve(null),
          getChangeRequest: () => Promise.resolve(ticket),
          commentOnChangeRequest: () => Promise.resolve({ commentId: 'c' }),
          pollChangeRequestEvents: () => Promise.resolve({ kind: 'not_modified' }),
          ...(o.codePodAccess ? { podAccess: () => Promise.resolve(o.codePodAccess!() as PodAccess | null) } : {}),
          runnerTools: o.runnerTools ?? [
            {
              name: 'stubctl',
              version: '1.0.0',
              tokenEnv: 'STUB_TOKEN',
              artifacts: [{ arch: 'amd64', url: 'https://x.test/stubctl.tgz', sha256: SHA }],
            },
          ],
        },
        ...(o.directory ? { directory: o.directory } : {}),
        ...(o.webhookAdmin ? { webhookAdmin: o.webhookAdmin } : {}),
      };
    },
  };
}

const goodUser = { providerUserId: '1', login: 'octo', displayName: 'Octo Cat' };

function directoryOf(o: { users?: unknown[]; unknown?: unknown }): DirectoryPart {
  return {
    listUsers: (_ctx, i) => Promise.resolve((o.users ?? [goodUser]).slice(0, i.limit) as ProviderUser[]),
    lookupUser: () => Promise.resolve((o.unknown ?? null) as ProviderUser | null),
  };
}

const directoryManifest: ProviderManifest = { ...manifest, offers: { ...manifest.offers, directory: true } };

const deps: PluginDeps = {
  config: {},
  fetch: () => Promise.resolve(new Response('{}', { status: 200 })),
  now: () => new Date('2026-01-01T00:00:00Z'),
  publicOrigin: 'https://desk.test',
  log: { warn: () => undefined },
};

const fixtures: ContractFixtures = {
  connection: { connectionId: 'c1', externalId: 'acct', config: {}, credential: { token: SECRET } },
  webhook: {
    headers: { 'x-sig': 'good' },
    rawBody: '{"a":1}',
    secret: 's',
    expectSide: 'board',
    badHeaders: { 'x-sig': 'bad' },
  },
  boardPath: 'b',
  ticketRef: '1',
  repoPath: 'o/r',
  branch: 'feat',
  form: { methodId: 'token', fields: { token: SECRET } },
};

function failed(report: ContractReport): string[] {
  return report.checks.filter((c) => !c.ok).map((c) => c.name);
}

type TargetImpl = NonNullable<ProviderRuntime['connect']['registerWebhookTarget']>;

function withTarget(registerWebhookTarget: TargetImpl, deploymentReady?: () => boolean): ProviderPackage {
  const pkg = stubPackage();
  return {
    ...pkg,
    create(d: PluginDeps): ProviderRuntime {
      const rt = pkg.create(d);
      return {
        ...rt,
        connect: { ...rt.connect, registerWebhookTarget },
        webhook: rt.webhook && deploymentReady ? { ...rt.webhook, deploymentReady } : rt.webhook,
      };
    },
  };
}

function targetFixtures(countHooks: () => Promise<number>): ContractFixtures {
  return {
    ...fixtures,
    webhookTarget: { path: 'o/r', url: 'https://desk.test/hook', secret: 's', countHooks },
  };
}

describe('webhook target checks', () => {
  it('a conforming fake plugin passes the webhook-target checks', async () => {
    let hooks = 0;
    const pkg = withTarget(
      () => {
        hooks = 1;
        return Promise.resolve({ status: 'registered', scope: 'target' });
      },
      () => true,
    );
    const report = await runContractChecks({ pkg, deps, fixtures: targetFixtures(() => Promise.resolve(hooks)) });
    expect(report.failures).toEqual([]);
    const names = report.checks.map((c) => c.name);
    expect(names).toContain('registerWebhookTarget result parses');
    expect(names).toContain('registering twice creates one hook');
    expect(names).toContain('deploymentReady returns a boolean');
  });

  it('a plugin that creates a second hook fails "registering twice creates one hook"', async () => {
    let hooks = 0;
    const pkg = withTarget(() => {
      hooks += 1;
      return Promise.resolve({ status: 'registered', scope: 'target' });
    });
    const report = await runContractChecks({ pkg, deps, fixtures: targetFixtures(() => Promise.resolve(hooks)) });
    expect(failed(report)).toEqual(['registering twice creates one hook']);
  });

  it('a plugin returning { status: "ok" } fails "registerWebhookTarget result parses"', async () => {
    const pkg = withTarget(() => Promise.resolve({ status: 'ok' } as never));
    const report = await runContractChecks({ pkg, deps, fixtures: targetFixtures(() => Promise.resolve(1)) });
    expect(failed(report)).toContain('registerWebhookTarget result parses');
  });

  it('a manifest with a webhookTip and docsUrl passes "manifest webhookTip and docsUrl parse"', async () => {
    const pkg = {
      ...withTarget(() => Promise.resolve({ status: 'registered', scope: 'target' })),
      manifest: { ...manifest, webhookTip: 'Needs admin rights', docsUrl: 'https://example.com/docs' },
    };
    const report = await runContractChecks({ pkg, deps, fixtures: targetFixtures(() => Promise.resolve(1)) });
    const c = report.checks.find((x) => x.name === 'manifest webhookTip and docsUrl parse');
    expect(c?.ok).toBe(true);
  });
});

describe('runContractChecks', () => {
  it('a plugin without setup still passes the contract checks', async () => {
    expect(manifest.connect.some((m) => m.kind === 'redirect' && m.setup !== undefined)).toBe(false);
    const report = await runContractChecks({ pkg: stubPackage(), deps, fixtures });
    expect(failed(report)).toEqual([]);
  });

  it('a well-formed stub package passes every check', async () => {
    const report = await runContractChecks({ pkg: stubPackage(), deps, fixtures });
    expect(report.failures).toEqual([]);
    expect(failed(report)).toEqual([]);
    expect(report.checks.length).toBeGreaterThan(8);
  });

  it('a package whose getTicket returns an extra Buffer field fails "plain data"', async () => {
    const pkg = stubPackage({ getTicket: () => Promise.resolve({ ...ticket, raw: Buffer.from('x') }) });
    const report = await runContractChecks({ pkg, deps, fixtures });
    expect(failed(report)).toContain('plain data: board.getTicket');
    expect(report.failures.length).toBeGreaterThan(0);
  });

  it('a verifier that accepts a tampered body fails', async () => {
    const pkg = stubPackage({ verifyWebhook: () => Promise.resolve('ok') });
    const report = await runContractChecks({ pkg, deps, fixtures });
    expect(failed(report)).toEqual(
      expect.arrayContaining(['verifyWebhook rejects tampered body', 'verifyWebhook rejects bad headers']),
    );
  });

  it('a thrown plain Error fails "PluginError only"', async () => {
    const pkg = stubPackage({ getTicket: () => Promise.reject(new Error('boom')) });
    const failingDeps: PluginDeps = { ...deps, fetch: () => Promise.resolve(new Response('', { status: 200 })) };
    const report = await runContractChecks({ pkg, deps: failingDeps, fixtures });
    expect(failed(report)).toContain('PluginError only: board.getTicket');
  });

  describe('podAccess probe', () => {
    const valid = {
      credentials: [{ id: 'tok', value: SECRET }],
      routes: [
        {
          credentialId: 'tok',
          hosts: ['x.test'],
          methods: [],
          paths: ['/o/**'],
          attach: { kind: 'basic' },
        },
      ],
      env: [],
    };
    const invalid = { ...valid, routes: [{ ...valid.routes[0], credentialId: 'missing' }] };

    it('passes a valid code and board declaration', async () => {
      const pkg = stubPackage({ codePodAccess: () => valid, boardPodAccess: () => null });
      const report = await runContractChecks({ pkg, deps, fixtures });
      expect(failed(report)).toEqual([]);
      expect(report.checks.map((c) => c.name)).toContain('output parses: code.podAccess');
      expect(report.checks.map((c) => c.name)).toContain('output parses: board.podAccess');
    });

    it('fails an invalid declaration', async () => {
      const pkg = stubPackage({ codePodAccess: () => invalid });
      const report = await runContractChecks({ pkg, deps, fixtures });
      expect(failed(report)).toContain('output parses: code.podAccess');
    });

    it('is skipped for a part without podAccess', async () => {
      const report = await runContractChecks({ pkg: stubPackage(), deps, fixtures });
      expect(report.checks.map((c) => c.name).filter((n) => n.includes('podAccess'))).toEqual([]);
    });
  });

  it('a board podEnv with upper-case names passes, and one with a name the host refuses fails (#532)', async () => {
    const good = stubPackage({ podEnv: () => ({ STUB_TOKEN: 'v1' }) });
    const ok = await runContractChecks({ pkg: good, deps, fixtures });
    expect(failed(ok)).toEqual([]);
    expect(ok.checks.map((c) => c.name)).toContain('output parses: board.podEnv');
    const bad = stubPackage({ podEnv: () => ({ 'bad name': 'v1' }) });
    const report = await runContractChecks({ pkg: bad, deps, fixtures });
    expect(failed(report)).toContain('output parses: board.podEnv');
  });

  it('a runner tool with an http URL fails', async () => {
    const pkg = stubPackage({
      runnerTools: [
        {
          name: 'stubctl',
          version: '1.0.0',
          tokenEnv: 'STUB_TOKEN',
          artifacts: [{ arch: 'amd64', url: 'http://x.test/stubctl.tgz', sha256: SHA }],
        },
      ],
    });
    const report = await runContractChecks({ pkg, deps, fixtures });
    expect(failed(report)).toContain('runnerTools use https and sha256');
  });

  it('a runner tool with a short sha256 fails', async () => {
    const pkg = stubPackage({
      runnerTools: [
        {
          name: 'stubctl',
          version: '1.0.0',
          tokenEnv: 'STUB_TOKEN',
          artifacts: [{ arch: 'amd64', url: 'https://x.test/a.tgz', sha256: 'abc' }],
        },
      ],
    });
    const report = await runContractChecks({ pkg, deps, fixtures });
    expect(failed(report)).toContain('runnerTools use https and sha256');
  });

  it('a manifest with another contract major fails', async () => {
    const pkg = stubPackage({ manifest: { ...manifest, contractVersion: '1.0.0' } });
    const report = await runContractChecks({ pkg, deps, fixtures });
    expect(failed(report)).toContain('contractVersion major matches');
  });

  it('a manifest that does not parse fails and stops early', async () => {
    const pkg = stubPackage({ manifest: { ...manifest, id: 'NOPE' } });
    const report = await runContractChecks({ pkg, deps, fixtures });
    expect(failed(report)).toContain('manifest parses');
  });

  describe('directory', () => {
    const withDir = { ...fixtures, directory: { scope: 'o/r' } };

    it('a stub plugin with a well-formed directory passes', async () => {
      const pkg = stubPackage({ manifest: directoryManifest, directory: directoryOf({}) });
      const report = await runContractChecks({ pkg, deps, fixtures: withDir });
      expect(failed(report)).toEqual([]);
      expect(report.checks.map((c) => c.name)).toEqual(
        expect.arrayContaining(['directory.listUsers within limit', 'directory.lookupUser unknown ref is null']),
      );
    });

    it('listUsers returning more than the limit fails', async () => {
      const users = [goodUser, goodUser, goodUser, goodUser];
      const pkg = stubPackage({
        manifest: directoryManifest,
        directory: {
          listUsers: () => Promise.resolve(users),
          lookupUser: () => Promise.resolve(null),
        },
      });
      const report = await runContractChecks({ pkg, deps, fixtures: withDir });
      expect(failed(report)).toContain('directory.listUsers within limit');
    });

    it('a listed user with an empty id fails', async () => {
      const pkg = stubPackage({
        manifest: directoryManifest,
        directory: directoryOf({ users: [{ ...goodUser, providerUserId: '' }] }),
      });
      const report = await runContractChecks({ pkg, deps, fixtures: withDir });
      expect(failed(report)).toContain('output parses: directory.listUsers');
    });

    it('lookupUser of an unknown ref that is not null fails', async () => {
      const pkg = stubPackage({ manifest: directoryManifest, directory: directoryOf({ unknown: goodUser }) });
      const report = await runContractChecks({ pkg, deps, fixtures: withDir });
      expect(failed(report)).toContain('directory.lookupUser unknown ref is null');
    });

    it('an offered directory that is missing fails', async () => {
      const pkg = stubPackage({ manifest: directoryManifest });
      const report = await runContractChecks({ pkg, deps, fixtures: withDir });
      expect(failed(report)).toContain('declared parts exist');
    });
  });

  it('an offered part that is missing fails', async () => {
    const pkg = stubPackage({ manifest: { ...manifest, offers: { ...manifest.offers, directory: true } } });
    const report = await runContractChecks({ pkg, deps, fixtures });
    expect(failed(report)).toContain('declared parts exist');
  });

  it('a secret shape that matches no fixture credential fails', async () => {
    const pkg = stubPackage({ manifest: { ...manifest, secretShapes: ['zzz_[0-9]{4}'] } });
    const report = await runContractChecks({ pkg, deps, fixtures });
    expect(failed(report)).toContain('secretShapes match fixture credentials');
  });

  it('a webhook parse with the wrong side fails', async () => {
    const report = await runContractChecks({
      pkg: stubPackage(),
      deps,
      fixtures: { ...fixtures, webhook: { ...fixtures.webhook!, expectSide: 'code' } },
    });
    expect(failed(report)).toContain('parseWebhook side matches');
  });
});

describe('recordedTransport', () => {
  it('answers a matching exchange with its status, body and headers', async () => {
    const t = recordedTransport([
      { method: 'GET', url: 'https://x.test/a', status: 201, body: { ok: true }, headers: { 'x-h': '1' } },
      { method: 'POST', url: /\/b$/, status: 200, body: 'raw' },
    ]);
    const a = await t.fetch('https://x.test/a');
    expect(a.status).toBe(201);
    expect(await a.json()).toEqual({ ok: true });
    expect(a.headers.get('x-h')).toBe('1');
    const b = await t.fetch('https://x.test/b', { method: 'POST' });
    expect(await b.text()).toBe('raw');
    expect(t.unmatched()).toEqual([]);
  });

  it('reports unmatched requests', async () => {
    const t = recordedTransport([{ method: 'GET', url: 'https://x.test/a', status: 200 }]);
    const res = await t.fetch('https://x.test/other', { method: 'DELETE' });
    expect(res.status).toBe(404);
    expect(t.unmatched()).toEqual(['DELETE https://x.test/other']);
  });
});

describe('webhookSetup', () => {
  const setup = {
    values: [{ label: 'Content type', value: 'application/json' }],
    steps: ['Open the repository settings'],
    usesSecret: true,
  };

  it('a manifest with webhookSetup passes the contract checks and is recorded', async () => {
    const pkg = stubPackage({ manifest: { ...manifest, webhookSetup: setup } });
    const report = await runContractChecks({ pkg, deps, fixtures });
    expect(failed(report)).toEqual([]);
    expect(report.checks.map((c) => c.name)).toContain('webhookSetup parses');
  });

  it('a manifest without webhookSetup does not record the check', async () => {
    const report = await runContractChecks({ pkg: stubPackage(), deps, fixtures });
    expect(report.checks.map((c) => c.name)).not.toContain('webhookSetup parses');
  });

  it('a webhookSetup without usesSecret fails', async () => {
    const { usesSecret: _omit, ...partial } = setup;
    const pkg = stubPackage({ manifest: { ...manifest, webhookSetup: partial } as unknown as ProviderManifest });
    const report = await runContractChecks({ pkg, deps, fixtures });
    expect(failed(report)).toContain('manifest parses');
  });

  it('the SDK contract version is 2.22.0', () => {
    expect(CONTRACT_VERSION).toBe('2.22.0');
  });

  it('issuedSecret with usesSecret is recorded', async () => {
    const issued = { label: 'Signing token', help: 'Copy it.' };
    const pkg = stubPackage({ manifest: { ...manifest, webhookSetup: { ...setup, issuedSecret: issued } } });
    const report = await runContractChecks({ pkg, deps, fixtures });
    expect(failed(report)).toEqual([]);
    expect(report.checks.map((c) => c.name)).toContain('webhookSetup.issuedSecret');
  });

  it('issuedSecret without usesSecret fails', async () => {
    const issued = { label: 'Signing token', help: 'Copy it.' };
    const pkg = stubPackage({
      manifest: { ...manifest, webhookSetup: { ...setup, usesSecret: false, issuedSecret: issued } },
    });
    const report = await runContractChecks({ pkg, deps, fixtures });
    expect(failed(report)).toContain('webhookSetup.issuedSecret');
  });

  describe('managed webhook', () => {
    const managed = { ...manifest, webhookSetup: { ...setup, managed: { listensFor: 'card comments' } } };
    const admin = {
      list: () => Promise.resolve([{ id: 'w1', path: 'b' }]),
      create: () => Promise.resolve({ id: 'w2' }),
      remove: () => Promise.resolve(),
    };

    it('a manifest with webhookSetup.managed parses with messages', async () => {
      const withMessages = {
        ...manifest,
        webhookSetup: { ...setup, managed: { listensFor: 'card comments', messages: { webhook_unreachable: 'No' } } },
      };
      const report = await runContractChecks({
        pkg: stubPackage({ manifest: withMessages, webhookAdmin: admin }),
        deps,
        fixtures,
      });
      expect(failed(report)).toEqual([]);
    });

    it('a managed message keyed by an unknown reason fails the manifest', async () => {
      const unknown = {
        ...manifest,
        webhookSetup: { ...setup, managed: { listensFor: 'card comments', messages: { not_a_reason: 'No' } } },
      };
      const report = await runContractChecks({
        pkg: stubPackage({ manifest: unknown as unknown as ProviderManifest, webhookAdmin: admin }),
        deps,
        fixtures,
      });
      expect(failed(report)).toContain('manifest parses');
    });

    it('a plugin that declares managed without webhookAdmin fails', async () => {
      const report = await runContractChecks({ pkg: stubPackage({ manifest: managed }), deps, fixtures });
      expect(failed(report)).toContain('managed webhook has webhookAdmin');
    });

    it('a plugin that declares managed with a partial webhookAdmin fails', async () => {
      const partial = { list: admin.list } as unknown as WebhookAdminPart;
      const report = await runContractChecks({
        pkg: stubPackage({ manifest: managed, webhookAdmin: partial }),
        deps,
        fixtures,
      });
      expect(failed(report)).toContain('managed webhook has webhookAdmin');
    });

    it('a plugin with all three webhookAdmin methods passes', async () => {
      const report = await runContractChecks({
        pkg: stubPackage({ manifest: managed, webhookAdmin: admin }),
        deps,
        fixtures,
      });
      expect(failed(report)).toEqual([]);
      expect(report.checks.map((c) => c.name)).toContain('managed webhook has webhookAdmin');
    });

    it('a manifest without managed does not record the check', async () => {
      const report = await runContractChecks({ pkg: stubPackage(), deps, fixtures });
      expect(report.checks.map((c) => c.name)).not.toContain('managed webhook has webhookAdmin');
    });
  });
});

describe('sign-in file methods', () => {
  const type = (signInFile: boolean) => [{ type: 'auth_json' as const, signInFile }];
  const signInExpiresAt = () => null;
  const refreshSignIn = () => Promise.resolve({ value: 'v', expiresAt: null });

  it('fails a sign-in file type with either method missing and passes with both', () => {
    expect(signInFileProblems(type(true), {})).toEqual(['signInExpiresAt', 'refreshSignIn']);
    expect(signInFileProblems(type(true), { signInExpiresAt })).toEqual(['refreshSignIn']);
    expect(signInFileProblems(type(true), { refreshSignIn })).toEqual(['signInExpiresAt']);
    expect(signInFileProblems(type(true), { signInExpiresAt, refreshSignIn })).toEqual([]);
    expect(signInFileProblems(type(false), {})).toEqual([]);
  });
});

describe('redirect connect checks: lookupConnect, lookup: true and confirmConnect', () => {
  type Connect = ProviderRuntime['connect'];
  const redirect = { methodId: 'app', setup: { appId: '1' }, account: '7' };
  const conforming: Partial<Connect> = {
    startConnect: () => Promise.resolve({ url: 'https://x.test/install', lookup: true }),
    lookupConnect: () => Promise.resolve({ accounts: [{ id: '7', name: 'Seven' }] }),
    confirmConnect: (i) =>
      Promise.resolve({ url: `https://x.test/authorize?state=${i.state}`, account: i.account ?? '' }),
    completeConnect: () => Promise.reject(new PluginError('conflict', { reason: 'confirmation_required' })),
  };
  const run = (connect: Partial<Connect>, withFixture = true) => {
    const pkg = stubPackage();
    return runContractChecks({
      pkg: {
        ...pkg,
        create(d: PluginDeps): ProviderRuntime {
          const rt = pkg.create(d);
          return { ...rt, connect: { ...rt.connect, ...connect } };
        },
      },
      deps,
      // No form fixture: the stubbed completeConnect stands for the redirect one.
      fixtures: { ...fixtures, form: undefined, ...(withFixture ? { redirect } : {}) },
    });
  };

  it('a conforming plugin passes them', async () => {
    const report = await run(conforming);
    expect(report.failures).toEqual([]);
    expect(report.checks.map((c) => c.name)).toEqual(
      expect.arrayContaining([
        'output parses: connect.lookupConnect',
        'lookup: true has lookupConnect',
        'confirmConnect keeps the account and the state',
        'completeConnect refuses an account without its proof',
      ]),
    );
  });

  it('lookup: true without lookupConnect fails', async () => {
    const { lookupConnect: _none, ...without } = conforming;
    expect(failed(await run(without))).toEqual(['lookup: true has lookupConnect']);
  });

  it('a lookupConnect answer of another shape fails', async () => {
    const report = await run({
      ...conforming,
      lookupConnect: () => Promise.resolve({ accounts: [{ id: 7 }] } as never),
    });
    expect(failed(report)).toContain('output parses: connect.lookupConnect');
  });

  it('a confirmConnect that drops the state or swaps the account fails', async () => {
    const report = await run({
      ...conforming,
      confirmConnect: () => Promise.resolve({ url: 'https://x.test/authorize', account: '8' }),
    });
    expect(failed(report)).toEqual(['confirmConnect keeps the account and the state']);
  });

  it('a plugin that asks for a confirmation and connects without it fails', async () => {
    const report = await run({ ...conforming, completeConnect: stubPackage().create(deps).connect.completeConnect });
    expect(failed(report)).toEqual(['completeConnect refuses an account without its proof']);
  });

  it('a plugin with these members and no redirect fixture fails', async () => {
    expect(failed(await run(conforming, false))).toEqual(['redirect fixture for lookupConnect and confirmConnect']);
  });

  it('a redirect method with setup fields and no redirect fixture fails, without either member', async () => {
    const report = await runContractChecks({
      pkg: {
        ...stubPackage(),
        manifest: {
          ...manifest,
          connect: [
            {
              kind: 'redirect',
              id: 'app',
              label: 'App',
              description: 'Bring your own App',
              actsAsPerson: false,
              setup: [{ key: 'appId', label: 'App ID', type: 'text' }],
            },
          ],
        },
      },
      deps,
      fixtures: { ...fixtures, form: undefined },
    });
    expect(failed(report)).toContain('redirect fixture for redirect methods with setup fields');
  });
});

describe('guideProblems', () => {
  const OK =
    'Use `<PUBLIC_ORIGIN>` and `<KEY>`.\n\n## Official docs\n\n- [Docs](https://example.com), checked 2026-12-29\n';

  it('accepts a safe guide', () => expect(guideProblems(OK)).toEqual([]));

  it.each([
    ['bare placeholder', 'Open <slug>.'],
    ['mistyped placeholder', '`<PUBLIC-ORIGIN>`'],
    ['lower-case placeholder', '`<public_origin>`'],
    ['relative link', '[x](/docs/a.md)'],
    ['http link', '[x](http://example.com)'],
    ['reference link', '[x]: ../a.md'],
    ['image', '![x](https://example.com/a.png)'],
    ['token', '`ghp_abcdefghijklmnopqrstuvwxyz0123456789`'],
    ['private key', '```\n-----BEGIN RSA PRIVATE KEY-----\n```'],
    ['operator detail', 'Set GITLAB_BASE_URL.'],
    ['env file', 'Edit your .env file.'],
    ['draft mark', 'Shown once (to be checked).'],
  ])('flags a %s', (_n, bad) => expect(guideProblems(`${bad}\n\n${OK}`)).not.toEqual([]));

  it('flags a guide over 40,000 characters', () =>
    expect(guideProblems(`${'x'.repeat(40_000)}\n\n${OK}`)).not.toEqual([]));

  it('flags a guide with no dated official docs', () => {
    expect(guideProblems('text')).not.toEqual([]);
    expect(guideProblems('## Official docs\n\n- [Docs](https://example.com)\n')).not.toEqual([]);
  });

  it('allows the user-machine terms', () => {
    const terms = '`CODEX_HOME=~/.codex-agentdesk` `~/.codex` `auth.json` `opencode auth export` public `https`';
    expect(guideProblems(`${terms}\n\n${OK}`)).toEqual([]);
  });

  it('allows a provider address holding apps/', () =>
    expect(guideProblems(`Open https://trello.com/apps/admin.\n\n${OK}`)).toEqual([]));
});

describe('runContractChecks connect guides', () => {
  const withGuide = (guide: string) =>
    stubPackage({ manifest: { ...manifest, connect: manifest.connect.map((c) => ({ ...c, guide })) } });

  it('fails a connect method whose guide is unsafe', async () => {
    const report = await runContractChecks({ pkg: withGuide('Open <slug>.'), deps, fixtures });
    expect(failed(report)).toContain('connect guide is safe: token');
  });

  it('does not hold another author’s guide to the house content rules', async () => {
    const theirs = 'Set GITLAB_BASE_URL in your .env file (to be checked).';
    const report = await runContractChecks({ pkg: withGuide(theirs), deps, fixtures });
    expect(report.checks.find((c) => c.name === 'connect guide is safe: token')?.ok).toBe(true);
  });

  it('passes a connect method whose guide is safe', async () => {
    const safe = '## Official docs\n\n- [Docs](https://example.com), checked 2026-12-29\n';
    const report = await runContractChecks({ pkg: withGuide(safe), deps, fixtures });
    expect(report.checks.find((c) => c.name === 'connect guide is safe: token')?.ok).toBe(true);
  });
});
