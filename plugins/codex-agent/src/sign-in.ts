/**
 * The `auth.json` the Codex CLI writes for a ChatGPT sign-in, and the vendor's token endpoint. Host, path, client id
 * and file fields are what the pinned CLI (0.179.0) holds. No value from the file goes into an error.
 */
import { PluginError, type PodAccess } from '@agentdesk/plugin-sdk';
import { z } from 'zod';

const MODEL_HOST = 'chatgpt.com';
const AUTH_HOST = 'auth.openai.com';
const TOKEN_PATH = '/oauth/token';
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const ACCESS = '{{placeholder:access}}';
const REFRESH_TIMEOUT_MS = 20_000;
/** The pod's file needs the field; the broker answers the refresh, so what is sent there opens nothing. */
const NO_REFRESH = 'agentdesk-no-refresh-token';
/** The claims the CLI reads from the id token: who is signed in and on which plan. None of them signs anything in. */
const KEPT_CLAIMS = ['email', 'https://api.openai.com/auth', 'https://api.openai.com/profile'];

const AuthFile = z.looseObject({
  auth_mode: z.string().optional(),
  tokens: z.looseObject({
    id_token: z.string().optional(),
    access_token: z.string().min(1),
    refresh_token: z.string().min(1),
    account_id: z.string().optional(),
  }),
  last_refresh: z.string().optional(),
});
type AuthFile = z.infer<typeof AuthFile>;

function readFile(value: string): AuthFile | null {
  try {
    const parsed = AuthFile.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The claims of a JWT, or null when the text is not one. */
function claimsOf(token: string | undefined): Record<string, unknown> | null {
  const body = token?.split('.')[1];
  if (body === undefined) return null;
  try {
    const parsed = z.record(z.string(), z.unknown()).safeParse(JSON.parse(Buffer.from(body, 'base64url').toString()));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function expiryOf(accessToken: string): string | null {
  const exp = claimsOf(accessToken)?.exp;
  return typeof exp === 'number' ? new Date(exp * 1000).toISOString() : null;
}

/** An unsigned JWT with the account claims only: the CLI reads the id token itself and sends it nowhere. */
function unsignedIdToken(stored: string | undefined): string {
  const claims = claimsOf(stored) ?? {};
  const kept = Object.fromEntries(KEPT_CLAIMS.filter((k) => k in claims).map((k) => [k, claims[k]]));
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none', typ: 'JWT' })}.${part(kept)}.unsigned`;
}

/**
 * What a run pod may reach with a ChatGPT sign-in: the ChatGPT backend, with the access token swapped in by the
 * broker, and a token endpoint the broker answers itself. The pod's file holds a placeholder and no refresh token.
 */
export function signInPodAccess(value: string): PodAccess | null {
  const file = readFile(value);
  if (file === null) return null;
  const idToken = unsignedIdToken(file.tokens.id_token);
  return {
    credentials: [{ id: 'access', value: file.tokens.access_token }],
    routes: [
      {
        credentialId: 'access',
        hosts: [MODEL_HOST],
        methods: [],
        paths: ['/backend-api/**'],
        attach: { kind: 'header', name: 'authorization', prefix: 'Bearer ' },
      },
      {
        hosts: [AUTH_HOST],
        methods: ['POST'],
        paths: [TOKEN_PATH],
        answer: {
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ id_token: idToken, access_token: ACCESS, refresh_token: NO_REFRESH }),
        },
      },
    ],
    env: [
      {
        name: 'AGENT_CREDENTIAL_FILE',
        template: JSON.stringify({
          ...(file.auth_mode === undefined ? {} : { auth_mode: file.auth_mode }),
          OPENAI_API_KEY: null,
          tokens: {
            id_token: idToken,
            access_token: ACCESS,
            refresh_token: NO_REFRESH,
            ...(file.tokens.account_id === undefined ? {} : { account_id: file.tokens.account_id }),
          },
          ...(file.last_refresh === undefined ? {} : { last_refresh: file.last_refresh }),
        }),
      },
    ],
  };
}

export function signInExpiresAt(value: string): string | null {
  const file = readFile(value);
  return file === null ? null : expiryOf(file.tokens.access_token);
}

const Refreshed = z.looseObject({
  id_token: z.string().optional(),
  access_token: z.string().min(1),
  refresh_token: z.string().optional(),
});

/** The whole new stored file, from the vendor's token endpoint. */
export async function refreshSignIn(
  value: string,
  o: { fetch: typeof fetch; now: () => Date },
): Promise<{ value: string; expiresAt: string | null }> {
  const file = readFile(value);
  if (file === null) throw new PluginError('reauth');
  let res: Response;
  try {
    res = await o.fetch(`https://${AUTH_HOST}${TOKEN_PATH}`, {
      method: 'POST',
      // A token endpoint that stalls must not hold a run start: the stored token may still work.
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: CLIENT_ID,
        grant_type: 'refresh_token',
        refresh_token: file.tokens.refresh_token,
        scope: 'openid profile email',
      }),
    });
  } catch {
    throw new PluginError('unavailable');
  }
  if (res.status === 400 || res.status === 401 || res.status === 403) throw new PluginError('reauth');
  const body = res.ok ? Refreshed.safeParse(await res.json().catch(() => null)) : null;
  if (!body?.success) throw new PluginError('unavailable');
  const tokens = {
    ...file.tokens,
    ...(body.data.id_token === undefined ? {} : { id_token: body.data.id_token }),
    access_token: body.data.access_token,
    refresh_token: body.data.refresh_token ?? file.tokens.refresh_token,
  };
  return {
    value: JSON.stringify({ ...file, tokens, last_refresh: o.now().toISOString() }),
    expiresAt: expiryOf(tokens.access_token),
  };
}
