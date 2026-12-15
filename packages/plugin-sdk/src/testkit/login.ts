import { describe, expect, it } from 'vitest';
import {
  LoginDescriptorSchema,
  LoginManifestSchema,
  LoginProfileSchema,
  type LoginConfig,
  type LoginPackage,
} from '../login';
import { CONTRACT_VERSION } from '../version';
import type { RecordedExchange } from './transport';
import { recordedTransport } from './transport';

const major = (v: string): string => v.split('.')[0] ?? '';

/** A transport source for the checks: recorded exchanges the profile call may hit. */
type LoginTransport = ReturnType<typeof recordedTransport> | { fetch: typeof fetch };

export interface LoginContractOptions {
  sampleConfig: LoginConfig;
  transport: LoginTransport | RecordedExchange[];
  sampleProfileTokens: { accessToken: string };
}

/** Registers the vitest cases every login plugin must pass. Call it at the top level of a test file. */
export function runLoginContractChecks(pkg: LoginPackage, opts: LoginContractOptions): void {
  const transport = Array.isArray(opts.transport) ? recordedTransport(opts.transport) : opts.transport;
  const runtime = (): ReturnType<LoginPackage['create']> => pkg.create({ fetch: transport.fetch });

  describe(`login contract: ${pkg.manifest.id}`, () => {
    it('manifest is valid', () => {
      expect(LoginManifestSchema.safeParse(pkg.manifest).success).toBe(true);
    });

    it('contractVersion major equals the SDK major', () => {
      expect(major(pkg.manifest.contractVersion)).toBe(major(CONTRACT_VERSION));
    });

    it('fields include a clientId text field and a clientSecret secret field', () => {
      const byKey = new Map(pkg.manifest.fields.map((f) => [f.key, f.type]));
      expect(byKey.get('clientId')).toBe('text');
      expect(byKey.get('clientSecret')).toBe('secret');
    });

    it('describe returns an https endpoint', () => {
      const descriptor = LoginDescriptorSchema.parse(runtime().describe(opts.sampleConfig));
      const urls =
        'discoveryUrl' in descriptor.endpoints
          ? [descriptor.endpoints.discoveryUrl]
          : [descriptor.endpoints.authorizationUrl, descriptor.endpoints.tokenUrl];
      for (const url of urls) expect(url.startsWith('https://')).toBe(true);
    });

    it('profile returns a schema-valid LoginProfile', async () => {
      const profile = await runtime().profile({
        tokens: opts.sampleProfileTokens,
        fetch: transport.fetch,
        config: opts.sampleConfig,
      });
      expect(LoginProfileSchema.safeParse(profile).success).toBe(true);
    });

    it('a thrown error carries no field value or secret', async () => {
      const failing = pkg.create({ fetch: () => Promise.reject(new Error('transport down')) });
      const secrets = [...Object.values(opts.sampleConfig), opts.sampleProfileTokens.accessToken].filter(
        (v) => v.length > 0,
      );
      let message = '';
      try {
        await failing.profile({
          tokens: opts.sampleProfileTokens,
          fetch: () => Promise.reject(new Error('transport down')),
          config: opts.sampleConfig,
        });
      } catch (e) {
        message = e instanceof Error ? e.message : String(e);
      }
      for (const s of secrets) expect(message).not.toContain(s);
    });
  });
}
