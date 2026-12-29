import { z } from 'zod';
import { ConnectFieldSchema, GuideSchema } from './manifest';
import { ProviderIdSchema } from './ids';
import type { PluginDeps } from './plugins';

/** The fetch a login plugin receives; the host owns the transport. */
export type PluginFetch = PluginDeps['fetch'];

/** Non-secret field values of one login method, keyed by manifest field key. */
export type LoginConfig = Record<string, string>;

// manifest.ts keeps these two private; same rules as there.
const HttpsUrlSchema = z
  .string()
  .url()
  .refine((u) => u.startsWith('https://'), 'must be https');
const LogoPathSchema = z
  .string()
  .min(1)
  .regex(/^[^<>]*$/);

export const LoginManifestSchema = z.object({
  id: ProviderIdSchema,
  contractVersion: z.string().min(1),
  displayName: z.string().min(1),
  logo: LogoPathSchema,
  guide: GuideSchema.optional(),
  /** Always holds a text `clientId` and a secret `clientSecret`: the host passes them to the auth library. */
  fields: z
    .array(ConnectFieldSchema)
    .min(1)
    .refine((fields) => fields.some((f) => f.key === 'clientId' && f.type === 'text'), {
      message: 'fields need a text field with key clientId',
    })
    .refine((fields) => fields.some((f) => f.key === 'clientSecret' && f.type === 'secret'), {
      message: 'fields need a secret field with key clientSecret',
    }),
  guidance: z.object({
    /** Setup steps; a step may hold the token `{callbackUrl}`. */
    steps: z.array(z.string().min(1)).min(1),
    docsUrl: HttpsUrlSchema,
    links: z.array(z.object({ label: z.string().min(1), url: HttpsUrlSchema })).optional(),
  }),
});
export type LoginManifest = z.infer<typeof LoginManifestSchema>;

export const LoginDescriptorSchema = z.object({
  endpoints: z.union([
    z.object({ discoveryUrl: z.string().min(1) }),
    z.object({ authorizationUrl: z.string().min(1), tokenUrl: z.string().min(1) }),
  ]),
  scopes: z.array(z.string()),
  pkce: z.boolean(),
});
export type LoginDescriptor = z.infer<typeof LoginDescriptorSchema>;

export const LoginProfileSchema = z.object({
  subject: z.string().min(1),
  email: z.string().nullable(),
  emailVerified: z.boolean(),
  name: z.string().nullable(),
  handle: z.string().nullable(),
});
export type LoginProfile = z.infer<typeof LoginProfileSchema>;

export interface LoginRuntime {
  describe(config: LoginConfig): LoginDescriptor;
  profile(input: {
    tokens: { accessToken: string; idToken?: string };
    fetch: PluginFetch;
    config: LoginConfig;
  }): Promise<LoginProfile>;
}

export interface LoginPackage {
  manifest: LoginManifest;
  /** The saved config schema. It must hold the production rules (an https issuer, for one). */
  config: z.ZodType<LoginConfig>;
  /**
   * Optional: the config schema when the host allows insecure http (dev login on, production off). The host swaps it in
   * for `config` only then; a plugin without it keeps `config` in dev.
   */
  configFor?(allowInsecureHttp: boolean): z.ZodType<LoginConfig>;
  /** `allowInsecureHttp` is set by the host only in dev, so a plugin may accept an http issuer there. */
  create(deps: { fetch: PluginFetch; allowInsecureHttp?: boolean }): LoginRuntime;
}

/** Parses the manifest and returns the package; throws on a bad manifest. */
export function defineLoginPackage(pkg: LoginPackage): LoginPackage {
  LoginManifestSchema.parse(pkg.manifest);
  return pkg;
}
