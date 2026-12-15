import { defineLoginPackage, type LoginPackage, type LoginProfile } from '@agentdesk/plugin-sdk';
import { z } from 'zod';
import { googleLoginManifest } from './manifest';

const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const DISCOVERY_URL = 'https://accounts.google.com/.well-known/openid-configuration';

const GoogleLoginConfigSchema = z.object({ clientId: z.string().min(1) });

const UserinfoSchema = z.object({
  sub: z.string().min(1),
  email: z.string().nullable().optional(),
  email_verified: z.unknown().optional(),
  name: z.string().nullable().optional(),
});

export const googleLogin: LoginPackage = defineLoginPackage({
  manifest: googleLoginManifest,
  config: GoogleLoginConfigSchema,
  create({ fetch: defaultFetch }) {
    return {
      describe: () => ({
        endpoints: { discoveryUrl: DISCOVERY_URL },
        scopes: ['openid', 'email', 'profile'],
        pkce: true,
      }),
      async profile({ tokens, fetch: f }): Promise<LoginProfile> {
        const doFetch = f ?? defaultFetch;
        const res = await doFetch(USERINFO_URL, {
          method: 'GET',
          headers: { authorization: `Bearer ${tokens.accessToken}`, accept: 'application/json' },
        });
        if (!res.ok) throw new Error(`google login profile request failed with status ${res.status}`);
        const info = UserinfoSchema.parse(await res.json());
        return {
          subject: info.sub,
          email: info.email ?? null,
          emailVerified: info.email_verified === true,
          name: info.name ?? null,
          handle: null,
        };
      },
    };
  },
});
