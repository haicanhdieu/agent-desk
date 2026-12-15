import { defineLoginPackage, type LoginConfig, type LoginPackage, type LoginProfile } from '@agentdesk/plugin-sdk';
import { z } from 'zod';
import { oidcLoginManifest } from './manifest';

const issuerSchema = (allowHttp: boolean) =>
  z
    .string()
    .url()
    .refine((u) => u.startsWith('https://') || (allowHttp && u.startsWith('http://')), 'must be https');

const configSchema = (allowHttp: boolean) => z.object({ issuer: issuerSchema(allowHttp), clientId: z.string().min(1) });

const DiscoverySchema = z.object({ userinfo_endpoint: z.string().url().optional() });

const UserinfoSchema = z.object({
  sub: z.string().min(1),
  email: z.string().nullish(),
  // Any other type than `true` is unverified; an IdP that sends a string must not fail the sign-in.
  email_verified: z.unknown().optional(),
  name: z.string().nullish(),
  preferred_username: z.string().nullish(),
});

const discoveryUrlOf = (issuer: string): string => `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;

const build = (allowHttp: boolean): LoginPackage => {
  const schema = configSchema(allowHttp);
  const issuerOf = (config: LoginConfig): string => schema.parse(config).issuer;
  return defineLoginPackage({
    manifest: oidcLoginManifest,
    config: schema,
    create({ fetch: defaultFetch }) {
      return {
        describe: (config) => ({
          endpoints: { discoveryUrl: discoveryUrlOf(issuerOf(config)) },
          scopes: ['openid', 'email', 'profile'],
          pkce: true,
        }),
        async profile({ tokens, fetch: f, config }): Promise<LoginProfile> {
          const doFetch = f ?? defaultFetch;
          const found = await doFetch(discoveryUrlOf(issuerOf(config)), {
            method: 'GET',
            headers: { accept: 'application/json' },
          });
          if (!found.ok) throw new Error(`oidc login discovery request failed with status ${found.status}`);
          const { userinfo_endpoint: userinfoUrl } = DiscoverySchema.parse(await found.json());
          if (!userinfoUrl) throw new Error('oidc login discovery has no userinfo endpoint');
          // The bearer token goes to this URL: it must be https, as the issuer must be (http only in the dev build).
          if (!userinfoUrl.startsWith('https://') && !(allowHttp && userinfoUrl.startsWith('http://'))) {
            throw new Error('oidc login userinfo endpoint must be https');
          }
          const res = await doFetch(userinfoUrl, {
            method: 'GET',
            headers: { authorization: `Bearer ${tokens.accessToken}`, accept: 'application/json' },
          });
          if (!res.ok) throw new Error(`oidc login profile request failed with status ${res.status}`);
          const user = UserinfoSchema.parse(await res.json());
          return {
            subject: user.sub,
            email: user.email ?? null,
            emailVerified: user.email_verified === true && !!user.email,
            name: user.name ?? null,
            handle: user.preferred_username ?? null,
          };
        },
      };
    },
  });
};

export const oidcLogin: LoginPackage = build(false);

/** Registered in place of `oidcLogin` only when dev login is on. */
export const oidcLoginAllowingHttp: LoginPackage = build(true);
