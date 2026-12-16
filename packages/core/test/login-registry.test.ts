import { describe, expect, it } from 'vitest';
import { defineLoginPackage, type LoginPackage } from '@agentdesk/plugin-sdk';
import { z } from 'zod';
import { oidcLogin } from '@agentdesk/plugin-oidc-login';
import { LoginRegistry } from '../src/login';
import { BUILTIN_LOGIN_PACKAGES, DEV_ISSUER_LOGIN_PLUGIN_ID } from '../src/providers/builtin';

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

describe('LoginRegistry', () => {
  it('registry refuses a duplicate id', () => {
    expect(() => new LoginRegistry([fakeLoginPackage('gitlab'), fakeLoginPackage('gitlab')])).toThrow(/duplicate/i);
  });

  it('registry refuses another contract major', () => {
    expect(() => new LoginRegistry([fakeLoginPackage('gitlab', '1.0.0')])).toThrow(/contract/i);
  });

  describe('http issuers', () => {
    const httpConfig = { issuer: 'http://idp.example.test', clientId: 'c' };
    const describeHttp = (registry: LoginRegistry) =>
      registry.get('oidc')?.create({ fetch: globalThis.fetch }).describe(httpConfig);

    it('are refused by the oidc login package without allowInsecureHttp', () => {
      expect(() => describeHttp(new LoginRegistry(BUILTIN_LOGIN_PACKAGES))).toThrow();
    });

    it('are accepted when the registry is told dev login is on', () => {
      const registry = new LoginRegistry(BUILTIN_LOGIN_PACKAGES, { allowInsecureHttp: true });
      expect(describeHttp(registry)?.endpoints).toEqual({
        discoveryUrl: 'http://idp.example.test/.well-known/openid-configuration',
      });
    });

    it('are refused in production even when the flag is on', () => {
      const registry = new LoginRegistry(BUILTIN_LOGIN_PACKAGES, { allowInsecureHttp: true, production: true });
      expect(() => describeHttp(registry)).toThrow();
    });

    describe('saved config', () => {
      const configOf = (registry: LoginRegistry) => registry.get('oidc')?.config.safeParse(httpConfig).success;

      it('an http issuer is refused with dev login off', () => {
        expect(configOf(new LoginRegistry(BUILTIN_LOGIN_PACKAGES))).toBe(false);
        expect(configOf(new LoginRegistry(BUILTIN_LOGIN_PACKAGES, { allowInsecureHttp: false }))).toBe(false);
      });

      it('an http issuer is accepted with dev login on', () => {
        expect(configOf(new LoginRegistry(BUILTIN_LOGIN_PACKAGES, { allowInsecureHttp: true }))).toBe(true);
      });

      it('an http issuer is refused in production even when the flag is on', () => {
        expect(configOf(new LoginRegistry(BUILTIN_LOGIN_PACKAGES, { allowInsecureHttp: true, production: true }))).toBe(
          false,
        );
      });

      it('a plugin without a dev config keeps its own config', () => {
        const pkg = fakeLoginPackage('plain');
        expect(new LoginRegistry([pkg], { allowInsecureHttp: true }).get('plain')?.config).toBe(pkg.config);
      });
    });

    it('the registry hands the flag to create only when it is on', () => {
      const seen: (boolean | undefined)[] = [];
      const pkg = fakeLoginPackage('probe');
      const probe: LoginPackage = {
        ...pkg,
        create: (deps) => {
          seen.push(deps.allowInsecureHttp);
          return pkg.create(deps);
        },
      };
      new LoginRegistry([probe]).get('probe')?.create({ fetch: globalThis.fetch });
      new LoginRegistry([probe], { allowInsecureHttp: true }).get('probe')?.create({ fetch: globalThis.fetch });
      expect(seen).toEqual([undefined, true]);
    });
  });

  it('the dev issuer login plugin id is the oidc package manifest id', () => {
    expect(DEV_ISSUER_LOGIN_PLUGIN_ID).toBe(oidcLogin.manifest.id);
  });

  it('registry returns a package by id and lists all', () => {
    const a = fakeLoginPackage('gitlab');
    const b = fakeLoginPackage('github');
    const registry = new LoginRegistry([a, b]);
    expect(registry.get('github')).toBe(b);
    expect(registry.get('nope')).toBeUndefined();
    expect(registry.list()).toEqual([a, b]);
  });
});
