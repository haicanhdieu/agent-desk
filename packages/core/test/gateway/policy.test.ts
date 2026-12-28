import type { PluginDeps } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { compileGrant } from '../../src/broker';
import {
  compilePolicy,
  NetworkPolicySchema,
  type AlwaysReachable,
  type CompiledPolicy,
} from '../../src/gateway/policy';
import { BUILTIN_PROVIDER_PACKAGES } from '../../src/providers/builtin';

const policyOf = (rules: string[], always: AlwaysReachable[] = []) => compilePolicy({ rules, always });
const ask = (policy: CompiledPolicy, host: string, target = '/', port = 443) => policy.decide({ host, port, target });

const BLOCKED_SITE = { allowed: false, kind: 'site' };
const BLOCKED_PATH = { allowed: false, kind: 'path' };
const DIRECT = { allowed: true, via: 'direct' };
const BROKER = { allowed: true, via: 'broker' };

describe('compilePolicy', () => {
  it('matches hosts: exact, wildcard at any depth, never the bare domain', () => {
    const policy = policyOf(['example.com', '*.wild.test']);
    expect(ask(policy, 'EXAMPLE.com')).toEqual(DIRECT);
    expect(ask(policy, 'sub.example.com')).toEqual(BLOCKED_SITE);
    expect(ask(policy, 'a.wild.test')).toEqual(DIRECT);
    expect(ask(policy, 'b.a.wild.test')).toEqual(DIRECT);
    expect(ask(policy, 'wild.test')).toEqual(BLOCKED_SITE);
    expect(ask(policy, 'xwild.test')).toEqual(BLOCKED_SITE);
  });

  it('opens ports 80 and 443 for a rule and only the declared port for an always reachable host', () => {
    expect(ask(policyOf(['example.com']), 'example.com', '/', 80)).toEqual(DIRECT);
    expect(ask(policyOf(['example.com']), 'example.com', '/', 8443)).toEqual(BLOCKED_SITE);
    const policy = policyOf([], [{ host: 'code.test', port: 3443, paths: ['/scm/a/**'], via: 'broker' }]);
    expect(ask(policy, 'code.test', '/scm/a/info', 3443)).toEqual(BROKER);
    expect(ask(policy, 'code.test', '/scm/b/info', 3443)).toEqual(BLOCKED_PATH);
    expect(ask(policy, 'code.test', '/scm/a/info', 443)).toEqual(BLOCKED_SITE);
  });

  it('looks at the path of a rule that has one', () => {
    const policy = policyOf(['example.com/my-team/*']);
    expect(ask(policy, 'example.com', '/my-team/app.git')).toEqual(DIRECT);
    expect(ask(policy, 'example.com', '/other')).toEqual(BLOCKED_PATH);
  });

  it('does not look at the path when the rule has none', () => {
    expect(ask(policyOf(['example.com']), 'example.com', '/a/../b')).toEqual(DIRECT);
  });

  it('sends a host that is both always reachable and in a rule through the broker', () => {
    const policy = policyOf(['code.test'], [{ host: 'code.test', port: 443, paths: ['/repos/a/b/**'], via: 'broker' }]);
    expect(ask(policy, 'code.test', '/repos/a/b/pulls')).toEqual(BROKER);
    expect(ask(policy, 'code.test', '/other')).toEqual(BROKER);
  });

  it('goes direct to an always reachable host that is not the broker’s', () => {
    const policy = policyOf([], [{ host: 'Secret.test', port: 443, paths: ['/**'], via: 'direct' }]);
    expect(ask(policy, 'secret.TEST', '/x')).toEqual(DIRECT);
  });

  it('says whether any entry names a host and port', () => {
    const policy = policyOf(
      ['example.com/only/this'],
      [{ host: 'code.test', port: 3443, paths: ['/scm/a/**'], via: 'broker' }],
    );
    expect(policy.names('example.com', 443)).toBe(true);
    expect(policy.names('code.test', 3443)).toBe(true);
    expect(policy.names('code.test', 443)).toBe(false);
    expect(policy.names('other.test', 443)).toBe(false);
  });

  it('throws on a rule that does not parse', () => {
    expect(() => policyOf(['https://example.com'])).toThrow('rule');
  });

  it('takes version 2 only', () => {
    const one = {
      rules: ['example.com'],
      always: [{ host: 'code.test', port: 443, paths: ['/**'], via: 'broker' }],
    };
    for (const profiles of [{ setup: one }, { agent: one }, { setup: one, agent: one }]) {
      expect(NetworkPolicySchema.parse({ version: 2, profiles })).toEqual({ version: 2, profiles });
    }
    for (const refused of [
      { version: 1, rules: [], always: [] },
      { version: 1, profiles: { agent: one } },
      { version: 2, profiles: {} },
      { version: 2, profiles: { agent: one, 'post-run': one } },
      { version: 2, profiles: { agent: { ...one, open: true } } },
      { version: 2, profiles: { agent: one }, open: true },
    ]) {
      expect(NetworkPolicySchema.safeParse(refused).success).toBe(false);
    }
  });
});

const deps: PluginDeps = {
  config: {},
  fetch: () => Promise.reject(new Error('no network in tests')),
  now: () => new Date(0),
  publicOrigin: 'https://app.example.test',
  log: { warn: () => undefined },
};

/** The plugin's real routes for repository acme/app, as the policy of a run holds them. */
async function alwaysOfCodeHost(id: string): Promise<AlwaysReachable[]> {
  const run = { repoPath: 'acme/app', ticketRef: '12', boardPath: null };
  const code = BUILTIN_PROVIDER_PACKAGES.find((p) => p.manifest.id === id)?.create(deps).code;
  const ctx = { connectionId: 'c1', externalId: '1', config: {}, credential: {} };
  const access = await code?.podAccess?.(ctx, { run, workspaceToken: 'invented-value-0123456789' });
  if (!access) throw new Error(`no pod access for ${id}`);
  return compileGrant({ parts: [{ partKey: 'code', access }], run }).routes.flatMap((route) =>
    route.hosts.map((host) => ({ host, port: 443, paths: route.paths, via: 'broker' as const })),
  );
}

describe("a run with no rules and the plugins' real routes", () => {
  it.each([
    {
      id: 'github',
      git: 'github.com',
      api: 'api.github.com',
      own: '/repos/acme/app/pulls',
      other: '/repos/acme/other',
      graphql: '/graphql',
    },
    {
      id: 'gitlab',
      git: 'gitlab.com',
      api: 'gitlab.com',
      own: '/api/v4/projects/acme%2Fapp/merge_requests',
      other: '/api/v4/projects/acme%2Fother/merge_requests',
      graphql: '/api/graphql',
    },
  ])('blocks other repositories and allows its own on $id', async ({ id, git, api, own, other, graphql }) => {
    const policy = policyOf([], await alwaysOfCodeHost(id));
    expect(ask(policy, git, '/acme/app.git/info/refs?service=git-upload-pack')).toEqual(BROKER);
    expect(ask(policy, api, own)).toEqual(BROKER);
    expect(ask(policy, git, '/acme/other.git/info/refs?service=git-upload-pack')).toEqual(BLOCKED_PATH);
    expect(ask(policy, api, other)).toEqual(BLOCKED_PATH);
    expect(ask(policy, api, graphql)).toEqual(BROKER);
  });
});
