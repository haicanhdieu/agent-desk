/**
 * The `~/.gemini/oauth_creds.json` that Gemini CLI writes for a Google sign-in, and Google's token endpoint. The app's
 * client id and secret come from `PluginDeps.config`, which the host fills from the deployment's env: no value of either
 * is in this repository. No value from the file or the app goes into an error or a log.
 */
import { PluginError, type PluginDeps, type PodAccess } from '@agentdesk/plugin-sdk';
import { z } from 'zod';

export const GOOGLE_CLIENT_ID_ENV = 'AGENTDESK_GEMINI_OAUTH_CLIENT_ID';
export const GOOGLE_CLIENT_SECRET_ENV = 'AGENTDESK_GEMINI_OAUTH_CLIENT_SECRET';

const MODEL_HOST = 'cloudcode-pa.googleapis.com';
const AUTH_HOST = 'oauth2.googleapis.com';
const USER_HOST = 'www.googleapis.com';
const TOKEN_PATH = '/token';
const ACCESS = '{{placeholder:access}}';
const REFRESH_TIMEOUT_MS = 20_000;
/** The pod's file needs the field; the broker answers the refresh, so what is sent there opens nothing. */
const NO_REFRESH = 'agentdesk-no-refresh-token';
/** Far enough that the CLI never thinks it has to renew: the worker does that. */
const FAR_EXPIRY = Date.UTC(2099, 0, 1);
const ATTACH = { kind: 'header', name: 'authorization', prefix: 'Bearer ' } as const;

const AppConfig = z.object({
  [GOOGLE_CLIENT_ID_ENV]: z.string().min(1),
  [GOOGLE_CLIENT_SECRET_ENV]: z.string().min(1),
});

const SignInFile = z.looseObject({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expiry_date: z.unknown().optional(),
});

function readFile(value: string): z.infer<typeof SignInFile> | null {
  try {
    const parsed = SignInFile.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The time as ISO text, or null when the milliseconds are not a date. */
function isoOf(milliseconds: unknown): string | null {
  if (typeof milliseconds !== 'number') return null;
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * What a run pod may reach with a Google sign-in: Code Assist and the two calls that say who is signed in, with the
 * access token swapped in by the broker, and a token endpoint the broker answers itself. The pod's file holds a
 * placeholder, no refresh token and no id token.
 */
export function signInPodAccess(value: string): PodAccess | null {
  const file = readFile(value);
  if (file === null) return null;
  const swap = (host: string, path: string) => ({
    credentialId: 'access',
    hosts: [host],
    methods: [],
    paths: [path],
    attach: ATTACH,
  });
  return {
    credentials: [{ id: 'access', value: file.access_token }],
    routes: [
      swap(MODEL_HOST, '/**'),
      swap(AUTH_HOST, '/tokeninfo'),
      swap(USER_HOST, '/oauth2/v2/userinfo'),
      {
        hosts: [AUTH_HOST],
        methods: ['POST'],
        paths: [TOKEN_PATH],
        answer: {
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ access_token: ACCESS, expires_in: 3600, token_type: 'Bearer' }),
        },
      },
    ],
    env: [
      {
        name: 'AGENT_CREDENTIAL_FILE',
        template: JSON.stringify({
          access_token: ACCESS,
          refresh_token: NO_REFRESH,
          token_type: 'Bearer',
          expiry_date: FAR_EXPIRY,
        }),
      },
    ],
  };
}

export function signInExpiresAt(value: string): string | null {
  return isoOf(readFile(value)?.expiry_date);
}

const Refreshed = z.looseObject({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive(),
});
const Refused = z.looseObject({ error: z.literal('invalid_grant') });

/** The whole new stored file, from Google's token endpoint. */
export async function refreshSignIn(
  value: string,
  o: { config: PluginDeps['config']; fetch: typeof fetch; now: () => Date; log?: PluginDeps['log'] },
): Promise<{ value: string; expiresAt: string | null }> {
  const file = readFile(value);
  if (file === null) throw new PluginError('reauth');
  const app = AppConfig.safeParse(o.config);
  if (!app.success) {
    // Not `reauth`: pasting the file again would not help, the operator has to set the two variables.
    o.log?.warn(
      { variables: `${GOOGLE_CLIENT_ID_ENV}, ${GOOGLE_CLIENT_SECRET_ENV}` },
      'Google sign-in renewal is not configured',
    );
    throw new PluginError('unavailable');
  }
  let res: Response;
  try {
    res = await o.fetch(`https://${AUTH_HOST}${TOKEN_PATH}`, {
      method: 'POST',
      // A token endpoint that stalls must not hold a run start: the stored token may still work.
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
      // A 307 or 308 would send the client secret and the refresh token on to another address.
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: app.data[GOOGLE_CLIENT_ID_ENV],
        client_secret: app.data[GOOGLE_CLIENT_SECRET_ENV],
        grant_type: 'refresh_token',
        refresh_token: file.refresh_token,
      }).toString(),
    });
  } catch {
    throw new PluginError('unavailable');
  }
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new PluginError(Refused.safeParse(json).success ? 'reauth' : 'unavailable');
  const body = Refreshed.safeParse(json);
  if (!body.success) throw new PluginError('unavailable');
  const expiry = o.now().getTime() + body.data.expires_in * 1000;
  const expiresAt = isoOf(expiry);
  if (expiresAt === null) throw new PluginError('unavailable');
  return {
    value: JSON.stringify({
      ...file,
      access_token: body.data.access_token,
      refresh_token: body.data.refresh_token ?? file.refresh_token,
      expiry_date: expiry,
    }),
    expiresAt,
  };
}
