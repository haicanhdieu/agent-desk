import { defineLoginPackage, type LoginConfig, type LoginPackage, type LoginProfile } from '@agentdesk/plugin-sdk';
import { z } from 'zod';
import { keycloakLoginManifest } from './manifest';

export const KeycloakLoginConfigSchema = z.object({
  baseUrl: z
    .string()
    .url()
    .refine((u) => u.startsWith('https://'), 'must be https'),
  realm: z.string().regex(/^[A-Za-z0-9._-]+$/),
  clientId: z.string(),
});

const KeycloakUserinfoSchema = z.object({
  sub: z.string().min(1),
  email: z.string().nullish(),
  // Any other type than `true` is unverified; an IdP that sends a string must not fail the sign-in.
  email_verified: z.unknown().optional(),
  name: z.string().nullish(),
  preferred_username: z.string().nullish(),
});

const realmUrlOf = (config: LoginConfig): string => {
  const parsed = KeycloakLoginConfigSchema.parse(config);
  return `${parsed.baseUrl.replace(/\/+$/, '')}/realms/${encodeURIComponent(parsed.realm)}`;
};

export const keycloakLogin: LoginPackage = defineLoginPackage({
  manifest: keycloakLoginManifest,
  config: KeycloakLoginConfigSchema,
  create({ fetch: defaultFetch }) {
    return {
      describe(config) {
        return {
          endpoints: { discoveryUrl: `${realmUrlOf(config)}/.well-known/openid-configuration` },
          scopes: ['openid', 'email', 'profile'],
          pkce: true,
        };
      },
      async profile({ tokens, fetch: f, config }): Promise<LoginProfile> {
        const doFetch = f ?? defaultFetch;
        const res = await doFetch(`${realmUrlOf(config)}/protocol/openid-connect/userinfo`, {
          method: 'GET',
          headers: { authorization: `Bearer ${tokens.accessToken}`, accept: 'application/json' },
        });
        if (!res.ok) throw new Error(`keycloak login profile request failed with status ${res.status}`);
        const user = KeycloakUserinfoSchema.parse(await res.json());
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
