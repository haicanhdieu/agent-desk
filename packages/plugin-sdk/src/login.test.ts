import { describe, expect, it } from 'vitest';
import { CONTRACT_VERSION } from './version';
import { defineLoginPackage, LoginManifestSchema, type LoginManifest, type LoginPackage } from './login';
import { recordedTransport, runLoginContractChecks } from './testkit';
import { z } from 'zod';

const manifest: LoginManifest = {
  id: 'example',
  contractVersion: '2.6.0',
  displayName: 'Example',
  logo: 'example',
  fields: [
    { key: 'clientId', label: 'Client ID', type: 'text' },
    { key: 'clientSecret', label: 'Client secret', type: 'secret' },
  ],
  guidance: {
    steps: ['Create an app', 'Set the callback to {callbackUrl}'],
    docsUrl: 'https://example.com/docs',
  },
};

describe('login manifest', () => {
  it('accepts a valid manifest', () => {
    expect(LoginManifestSchema.safeParse(manifest).success).toBe(true);
  });

  it('rejects a manifest without a clientSecret secret field', () => {
    const bad = { ...manifest, fields: [manifest.fields[0], { key: 'clientSecret', label: 'S', type: 'text' }] };
    expect(LoginManifestSchema.safeParse(bad).success).toBe(false);
    expect(LoginManifestSchema.safeParse({ ...manifest, fields: [manifest.fields[0]] }).success).toBe(false);
  });

  it('rejects a manifest without a clientId text field', () => {
    expect(LoginManifestSchema.safeParse({ ...manifest, fields: [manifest.fields[1]] }).success).toBe(false);
  });

  it('rejects http docsUrl', () => {
    const bad = { ...manifest, guidance: { ...manifest.guidance, docsUrl: 'http://example.com/docs' } };
    expect(LoginManifestSchema.safeParse(bad).success).toBe(false);
  });

  it('rejects empty guidance steps', () => {
    const bad = { ...manifest, guidance: { ...manifest.guidance, steps: [] } };
    expect(LoginManifestSchema.safeParse(bad).success).toBe(false);
  });

  it('keeps an optional guide of 1 to 40,000 characters', () => {
    const parsed = LoginManifestSchema.parse({ ...manifest, guide: 'x'.repeat(40_000) });
    expect(parsed.guide).toHaveLength(40_000);
    for (const guide of ['', 'x'.repeat(40_001)]) {
      expect(LoginManifestSchema.safeParse({ ...manifest, guide }).success, `${guide.length}`).toBe(false);
    }
  });

  it('CONTRACT_VERSION is 2.23.0', () => {
    expect(CONTRACT_VERSION).toBe('2.23.0');
  });
});

describe('defineLoginPackage', () => {
  const pkg = (m: unknown): LoginPackage => ({
    manifest: m as LoginManifest,
    config: z.record(z.string(), z.string()),
    create: () => ({
      describe: () => ({
        endpoints: { discoveryUrl: 'https://example.com/.well-known/openid-configuration' },
        scopes: ['openid'],
        pkce: true,
      }),
      profile: () => Promise.resolve({ subject: '1', email: null, emailVerified: false, name: null, handle: null }),
    }),
  });

  it('returns a package with a valid manifest', () => {
    const p = pkg(manifest);
    expect(defineLoginPackage(p)).toBe(p);
  });

  it('keeps an optional configFor for the host to use in dev', () => {
    const dev = z.record(z.string(), z.string());
    const p = { ...pkg(manifest), configFor: (allow: boolean) => (allow ? dev : z.never()) };
    expect(defineLoginPackage(p).configFor?.(true)).toBe(dev);
  });

  it('throws on a bad manifest', () => {
    expect(() => defineLoginPackage(pkg({ ...manifest, fields: [] }))).toThrow();
  });
});

describe('runLoginContractChecks', () => {
  const good: LoginPackage = {
    manifest,
    config: z.record(z.string(), z.string()),
    create: ({ fetch }) => ({
      describe: () => ({
        endpoints: { discoveryUrl: 'https://example.com/.well-known/openid-configuration' },
        scopes: ['openid'],
        pkce: true,
      }),
      profile: async ({ tokens }) => {
        const res = await fetch('https://example.com/userinfo', {
          headers: { authorization: `Bearer ${tokens.accessToken}` },
        });
        if (!res.ok) throw new Error('userinfo failed');
        const body = z.object({ sub: z.string() }).parse(await res.json());
        return { subject: body.sub, email: null, emailVerified: false, name: null, handle: null };
      },
    }),
  };
  const transport = recordedTransport([
    { method: 'GET', url: 'https://example.com/userinfo', status: 200, body: { sub: 'u1' } },
  ]);

  runLoginContractChecks(good, {
    sampleConfig: { clientId: 'cid' },
    transport,
    sampleProfileTokens: { accessToken: 'tok' },
  });
});
