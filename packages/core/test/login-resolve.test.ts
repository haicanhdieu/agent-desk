import { describe, expect, it } from 'vitest';
import { defineLoginPackage, type LoginPackage } from '@agentdesk/plugin-sdk';
import { z } from 'zod';
import {
  LoginRegistry,
  LoginRuleError,
  assertSlugForPlugin,
  resolveLoginMethods,
  wouldLeaveNoEnabled,
  type LoginMethodRow,
} from '../src/login';
import { BUILTIN_LOGIN_PACKAGES } from '../src/providers/builtin';

function fakeLoginPackage(id: string, contractVersion = '2.5.0'): LoginPackage {
  return defineLoginPackage({
    manifest: {
      id,
      contractVersion,
      displayName: id,
      logo: `/logos/${id}.svg`,
      fields: [
        { key: 'clientId', label: 'Client ID', type: 'text' },
        { key: 'clientSecret', label: 'Client secret', type: 'secret' },
      ],
      guidance: { steps: ['Create an app'], docsUrl: 'https://example.com/docs' },
    },
    config: z.object({ clientId: z.string().min(1) }),
    create: () => ({
      describe: () => ({
        endpoints: { authorizationUrl: 'https://example.com/a', tokenUrl: 'https://example.com/t' },
        scopes: ['email'],
        pkce: true,
      }),
      profile: async () => ({ subject: 's', email: null, emailVerified: false, name: null, handle: null }),
    }),
  });
}

const fetchFake = (async () => new Response('{}')) as never;

function row(over: Partial<LoginMethodRow> & { id: string }): LoginMethodRow {
  return {
    pluginId: 'gitlab',
    slug: over.id,
    name: over.id,
    config: { clientId: 'cid' },
    enabled: true,
    ...over,
  };
}

function setup(rows: LoginMethodRow[], secrets: Record<string, Record<string, string> | undefined>) {
  const logs: { slug: string; reason: string }[] = [];
  const registry = new LoginRegistry([fakeLoginPackage('gitlab')]);
  const run = () =>
    resolveLoginMethods({
      registry,
      rows,
      readSecrets: async (id) => secrets[id],
      fetch: fetchFake,
      log: (r) => logs.push(r),
    });
  return { run, logs };
}

describe('resolveLoginMethods', () => {
  it('skips a method with invalid config and keeps the others', async () => {
    const { run, logs } = setup([row({ id: 'bad', config: { clientId: '' } }), row({ id: 'good' })], {
      bad: { clientSecret: 'x' },
      good: { clientSecret: 'y' },
    });
    const out = await run();
    expect(out.map((m) => m.slug)).toEqual(['good']);
    expect(out[0]).toMatchObject({ clientId: 'cid', clientSecret: 'y', pluginId: 'gitlab', logo: '/logos/gitlab.svg' });
    expect(out[0]?.descriptor.pkce).toBe(true);
    expect(logs).toEqual([{ slug: 'bad', reason: 'invalid-config' }]);
  });

  it('skips a method whose secret is missing', async () => {
    const { run, logs } = setup([row({ id: 'a' }), row({ id: 'b' })], { a: {}, b: undefined });
    expect(await run()).toEqual([]);
    expect(logs).toEqual([
      { slug: 'a', reason: 'missing-secret' },
      { slug: 'b', reason: 'missing-secret' },
    ]);
  });

  it('skips a method of an unknown plugin', async () => {
    const { run, logs } = setup([row({ id: 'a', pluginId: 'nope' })], { a: { clientSecret: 's' } });
    expect(await run()).toEqual([]);
    expect(logs).toEqual([{ slug: 'a', reason: 'unknown-plugin' }]);
  });

  it('never logs a config or secret value', async () => {
    const { run, logs } = setup(
      [
        row({ id: 'a', config: { clientId: 'SECRET-CID-VALUE', extra: 1 } }),
        row({ id: 'b', config: { clientId: '' } }),
      ],
      { a: {}, b: { clientSecret: 'SECRET-VALUE' } },
    );
    await run();
    const text = JSON.stringify(logs);
    expect(logs.length).toBe(2);
    expect(text).not.toContain('SECRET-VALUE');
    expect(text).not.toContain('SECRET-CID-VALUE');
    for (const l of logs) expect(Object.keys(l).sort()).toEqual(['reason', 'slug']);
  });

  it('ignores disabled rows', async () => {
    const { run, logs } = setup([row({ id: 'off', enabled: false })], { off: { clientSecret: 's' } });
    expect(await run()).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('resolved method profile delegates to the plugin runtime', async () => {
    const { run } = setup([row({ id: 'a' })], { a: { clientSecret: 's' } });
    const [m] = await run();
    await expect(m?.profile({ accessToken: 't' })).resolves.toMatchObject({ subject: 's' });
  });
});

describe('assertSlugForPlugin', () => {
  it('rejects slug github-evil for plugin gitlab', () => {
    expect(() => assertSlugForPlugin('gitlab', 'github-evil')).toThrow(LoginRuleError);
    try {
      assertSlugForPlugin('gitlab', 'github-evil');
    } catch (e) {
      expect((e as LoginRuleError).code).toBe('slug-takeover');
    }
  });

  it('accepts slug equal to the plugin id or prefixed by it', () => {
    expect(() => assertSlugForPlugin('gitlab', 'gitlab')).not.toThrow();
    expect(() => assertSlugForPlugin('gitlab', 'gitlab-corp')).not.toThrow();
    expect(() => assertSlugForPlugin('gitlab', 'gitlabcorp')).toThrow(LoginRuleError);
  });
});

describe('resolveLoginMethods with an http issuer', () => {
  const httpRow: LoginMethodRow = {
    id: 'dev',
    pluginId: 'oidc',
    slug: 'oidc-dev',
    name: 'Dev SSO',
    config: { issuer: 'http://idp.example.test', clientId: 'cid' },
    enabled: true,
  };
  const resolveWith = async (opts: { allowInsecureHttp?: boolean; production?: boolean }) => {
    const logs: { slug: string; reason: string }[] = [];
    const out = await resolveLoginMethods({
      registry: new LoginRegistry(BUILTIN_LOGIN_PACKAGES, opts),
      rows: [httpRow],
      readSecrets: async () => ({ clientSecret: 'y' }),
      fetch: fetchFake,
      log: (r) => logs.push(r),
    });
    return { out, logs };
  };

  it('keeps an http issuer when dev login is on', async () => {
    const { out, logs } = await resolveWith({ allowInsecureHttp: true });
    expect(out.map((m) => m.slug)).toEqual(['oidc-dev']);
    expect(logs).toEqual([]);
  });

  it('leaves an http issuer out when dev login is off', async () => {
    const { out, logs } = await resolveWith({});
    expect(out).toEqual([]);
    expect(logs).toEqual([{ slug: 'oidc-dev', reason: 'invalid-config' }]);
  });

  it('leaves an http issuer out in production', async () => {
    const { out } = await resolveWith({ allowInsecureHttp: true, production: true });
    expect(out).toEqual([]);
  });
});

describe('wouldLeaveNoEnabled', () => {
  it('wouldLeaveNoEnabled is true for the only enabled row and false with two', () => {
    const one = [
      { id: 'a', enabled: true },
      { id: 'b', enabled: false },
    ];
    expect(wouldLeaveNoEnabled(one, 'a')).toBe(true);
    expect(wouldLeaveNoEnabled(one, 'b')).toBe(false);
    const two = [
      { id: 'a', enabled: true },
      { id: 'b', enabled: true },
    ];
    expect(wouldLeaveNoEnabled(two, 'a')).toBe(false);
  });
});
