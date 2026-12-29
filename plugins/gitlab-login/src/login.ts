import { readFileSync } from 'node:fs';
import {
  CONTRACT_VERSION,
  defineLoginPackage,
  type LoginConfig,
  type LoginPackage,
  type LoginProfile,
} from '@agentdesk/plugin-sdk';
import { z } from 'zod';

const guide = (file: string): string => readFileSync(new URL(`../docs/user-guides/${file}`, import.meta.url), 'utf8');

const DEFAULT_BASE_URL = 'https://gitlab.com';

const GitlabLoginConfigSchema = z.object({
  clientId: z.string(),
  baseUrl: z
    .string()
    .url()
    .refine((u) => u.startsWith('https://'), 'must be https')
    .optional(),
});

const GitlabUserSchema = z.object({
  id: z.number().int(),
  username: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  confirmed_at: z.string().nullable().optional(),
});

const baseUrlOf = (config: LoginConfig): string => {
  const raw = config.baseUrl;
  return (raw !== undefined && raw !== '' ? raw : DEFAULT_BASE_URL).replace(/\/+$/, '');
};

export const gitlabLogin: LoginPackage = defineLoginPackage({
  manifest: {
    id: 'gitlab',
    contractVersion: CONTRACT_VERSION,
    displayName: 'GitLab',
    logo: 'gitlab',
    fields: [
      { key: 'clientId', label: 'Application ID', type: 'text' },
      { key: 'clientSecret', label: 'Secret', type: 'secret' },
      {
        key: 'baseUrl',
        label: 'GitLab address',
        type: 'url',
        optional: true,
        example: DEFAULT_BASE_URL,
        help: 'Leave empty for gitlab.com. Set it for a self-hosted GitLab.',
      },
    ],
    guide: guide('sign-in-gitlab.md'),
    guidance: {
      steps: [
        'In GitLab select your picture, Edit profile, then Access, Applications and add a new application.',
        'Set the redirect URI to {callbackUrl}.',
        'Tick the read_user scope and keep Confidential on.',
        'Copy the Application ID and Secret into the fields here.',
      ],
      docsUrl: 'https://docs.gitlab.com/ee/integration/oauth_provider.html',
    },
  },
  config: GitlabLoginConfigSchema,
  create({ fetch: defaultFetch }) {
    return {
      describe(config) {
        const base = baseUrlOf(config);
        return {
          endpoints: { authorizationUrl: `${base}/oauth/authorize`, tokenUrl: `${base}/oauth/token` },
          scopes: ['read_user'],
          pkce: true,
        };
      },
      async profile({ tokens, fetch: f, config }): Promise<LoginProfile> {
        const doFetch = f ?? defaultFetch;
        const res = await doFetch(`${baseUrlOf(config)}/api/v4/user`, {
          method: 'GET',
          headers: { authorization: `Bearer ${tokens.accessToken}`, accept: 'application/json' },
        });
        if (!res.ok) throw new Error(`gitlab login profile request failed with status ${res.status}`);
        const user = GitlabUserSchema.parse(await res.json());
        const confirmed = typeof user.confirmed_at === 'string' && user.confirmed_at !== '';
        return {
          subject: String(user.id),
          email: user.email ?? null,
          emailVerified: confirmed && !!user.email,
          name: user.name ?? null,
          handle: user.username ?? null,
        };
      },
    };
  },
});
