import { readFileSync } from 'node:fs';
import {
  CONTRACT_VERSION,
  defineLoginPackage,
  type LoginPackage,
  type LoginProfile,
  type PluginFetch,
} from '@agentdesk/plugin-sdk';
import { z } from 'zod';

const guide = (file: string): string => readFileSync(new URL(`../docs/user-guides/${file}`, import.meta.url), 'utf8');

const API = 'https://api.github.com';

const UserSchema = z.object({
  id: z.number().int(),
  login: z.string().min(1),
  name: z.string().nullable().optional(),
});
const EmailsSchema = z.array(z.object({ email: z.string(), primary: z.boolean(), verified: z.boolean() }));

const LoginConfigSchema = z.object({ clientId: z.string().min(1) });

async function getJson(fetchFn: PluginFetch, path: string, accessToken: string): Promise<unknown> {
  const res = await fetchFn(`${API}${path}`, {
    headers: { authorization: `Bearer ${accessToken}`, accept: 'application/vnd.github+json' },
  });
  if (!res.ok) throw new Error(`GitHub profile request failed with status ${res.status}`);
  return res.json();
}

export const githubLogin: LoginPackage = defineLoginPackage({
  manifest: {
    id: 'github',
    contractVersion: CONTRACT_VERSION,
    displayName: 'GitHub',
    logo: 'github',
    fields: [
      {
        key: 'clientId',
        label: 'Client ID',
        type: 'text',
        messages: { required: 'Enter the Client ID of the OAuth App.' },
      },
      {
        key: 'clientSecret',
        label: 'Client secret',
        type: 'secret',
        messages: { required: 'Enter the Client secret of the OAuth App.' },
      },
    ],
    guide: guide('sign-in-github.md'),
    guidance: {
      steps: [
        'In GitHub, open Settings, Developer settings, OAuth Apps and choose New OAuth App.',
        'Set the Authorization callback URL to {callbackUrl}.',
        'Create the app, then copy its Client ID and generate a Client secret.',
      ],
      docsUrl: 'https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app',
    },
  },
  config: LoginConfigSchema,
  create({ fetch: hostFetch }) {
    return {
      describe: () => ({
        endpoints: {
          authorizationUrl: 'https://github.com/login/oauth/authorize',
          tokenUrl: 'https://github.com/login/oauth/access_token',
        },
        scopes: ['read:user', 'user:email'],
        pkce: false,
      }),
      async profile({ tokens, fetch: fetchFn }): Promise<LoginProfile> {
        const f = fetchFn ?? hostFetch;
        const user = UserSchema.parse(await getJson(f, '/user', tokens.accessToken));
        const emails = await getJson(f, '/user/emails', tokens.accessToken).then(
          (body) => EmailsSchema.parse(body),
          () => [],
        );
        const primary = emails.find((e) => e.primary);
        return {
          subject: String(user.id),
          email: primary?.email ?? null,
          emailVerified: primary?.verified ?? false,
          name: user.name ?? null,
          handle: user.login,
        };
      },
    };
  },
});
