/**
 * The file `opencode auth export` prints: a list of logins, one active per provider, each an API key or a sign-in. Each
 * provider's hosts are fixed here, so a file naming one the plugin does not know declares nothing: its value would
 * otherwise reach the pod. No value from the file goes into an error.
 */
import { PluginError, type PodAccess } from '@agentdesk/plugin-sdk';
import { z } from 'zod';

const Entry = z.looseObject({
  id: z.string(),
  integrationID: z.string(),
  label: z.string().optional(),
  active: z.boolean(),
  value: z.discriminatedUnion('type', [
    z.looseObject({ type: z.literal('key'), key: z.string().min(1) }),
    z.looseObject({
      type: z.literal('oauth'),
      methodID: z.string(),
      refresh: z.string().min(1),
      access: z.string().min(1),
      expires: z.number(),
      metadata: z.looseObject({ accountID: z.string().optional() }).optional(),
    }),
  ]),
});
type Entry = z.infer<typeof Entry>;

type Route = PodAccess['routes'][number];
const REFRESH_TIMEOUT_MS = 20_000;

/** The one sign-in the pinned CLI has that the plugin serves: ChatGPT, by browser or by device code. */
const SIGN_IN = {
  provider: 'openai',
  methods: ['chatgpt-browser', 'chatgpt-headless'],
  modelHost: 'chatgpt.com',
  modelPaths: ['/backend-api/**'],
  authHost: 'auth.openai.com',
  tokenPath: '/oauth/token',
  clientId: 'app_EMoamEEZ73f0CkXaXp7hrann',
};

/** Where each provider's API key goes, and in which header. */
const KEYS: Record<string, { host: string; header: string; prefix?: string }> = {
  openai: { host: 'api.openai.com', header: 'authorization', prefix: 'Bearer ' },
  anthropic: { host: 'api.anthropic.com', header: 'x-api-key' },
  openrouter: { host: 'openrouter.ai', header: 'authorization', prefix: 'Bearer ' },
};

/** The pod's file needs the field; the broker answers the refresh, so what is sent there opens nothing. */
const NO_REFRESH = 'agentdesk-no-refresh-token';

function readFile(value: string): Entry[] | null {
  try {
    const parsed = z.array(Entry).safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const isSignIn = (e: Entry): boolean =>
  e.value.type === 'oauth' && e.integrationID === SIGN_IN.provider && SIGN_IN.methods.includes(e.value.methodID);

/** An unsigned JWT holding the account id only: the CLI reads it from a refresh answer and sends it nowhere. */
function unsignedIdToken(accountID: string | undefined): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = accountID === undefined ? {} : { chatgpt_account_id: accountID };
  return `${part({ alg: 'none', typ: 'JWT' })}.${part(claims)}.unsigned`;
}

function routesFor(e: Entry): Route[] | null {
  if (e.value.type === 'key') {
    const key = Object.hasOwn(KEYS, e.integrationID) ? KEYS[e.integrationID] : undefined;
    if (!key) return null;
    const attach = {
      kind: 'header' as const,
      name: key.header,
      ...(key.prefix === undefined ? {} : { prefix: key.prefix }),
    };
    return [{ credentialId: e.integrationID, hosts: [key.host], methods: [], paths: ['/**'], attach }];
  }
  if (!isSignIn(e)) return null;
  const answer = {
    id_token: unsignedIdToken(e.value.metadata?.accountID),
    access_token: `{{placeholder:${e.integrationID}}}`,
    refresh_token: NO_REFRESH,
    expires_in: 3600,
  };
  return [
    {
      credentialId: e.integrationID,
      hosts: [SIGN_IN.modelHost],
      methods: [],
      paths: SIGN_IN.modelPaths,
      attach: { kind: 'header', name: 'authorization', prefix: 'Bearer ' },
    },
    {
      hosts: [SIGN_IN.authHost],
      methods: ['POST'],
      paths: [SIGN_IN.tokenPath],
      answer: { status: 200, contentType: 'application/json', body: JSON.stringify(answer) },
    },
  ];
}

const secretOf = (e: Entry): string => (e.value.type === 'key' ? e.value.key : e.value.access);

/** The entry as the pod gets it: a placeholder for the value, no refresh token and only the account id. */
function forPod(e: Entry): Record<string, unknown> {
  const placeholder = `{{placeholder:${e.integrationID}}}`;
  const { id, integrationID, label, active, value } = e;
  return {
    id,
    integrationID,
    ...(label === undefined ? {} : { label }),
    active,
    value:
      value.type === 'key'
        ? { type: 'key', key: placeholder }
        : {
            type: 'oauth',
            methodID: value.methodID,
            refresh: NO_REFRESH,
            access: placeholder,
            expires: value.expires,
            ...(value.metadata?.accountID === undefined ? {} : { metadata: { accountID: value.metadata.accountID } }),
          },
  };
}

/** What a run pod may reach with a credentials file: each named provider's own hosts, and no other. */
export function credentialsFilePodAccess(value: string): PodAccess | null {
  // Only active logins are used by a run.
  const entries = (readFile(value) ?? []).filter((e) => e.active);
  if (entries.length === 0) return null;
  // The broker keys a credential by this id: two entries of one provider cannot both be kept.
  if (new Set(entries.map((e) => e.integrationID)).size !== entries.length) return null;
  const routes: Route[] = [];
  for (const entry of entries) {
    const own = routesFor(entry);
    if (own === null) return null;
    routes.push(...own);
  }
  return {
    credentials: entries.map((e) => ({ id: e.integrationID, value: secretOf(e) })),
    routes,
    env: [{ name: 'AGENT_CREDENTIAL_FILE', template: JSON.stringify(entries.map(forPod)) }],
  };
}

export function signInExpiresAt(value: string): string | null {
  const times = (readFile(value) ?? []).flatMap((e) => (e.active && e.value.type === 'oauth' ? [e.value.expires] : []));
  return times.length === 0 ? null : new Date(Math.min(...times)).toISOString();
}

const Refreshed = z.looseObject({
  access_token: z.string().min(1),
  refresh_token: z.string().optional(),
  expires_in: z.number().optional(),
});

async function refreshed(token: string, o: { fetch: typeof fetch }): Promise<z.infer<typeof Refreshed>> {
  let res: Response;
  try {
    res = await o.fetch(`https://${SIGN_IN.authHost}${SIGN_IN.tokenPath}`, {
      method: 'POST',
      // A token endpoint that stalls must not hold a run start: the stored token may still work.
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token, client_id: SIGN_IN.clientId }),
    });
  } catch {
    throw new PluginError('unavailable');
  }
  if (res.status === 400 || res.status === 401 || res.status === 403) throw new PluginError('reauth');
  const body = res.ok ? Refreshed.safeParse(await res.json().catch(() => null)) : null;
  if (!body?.success) throw new PluginError('unavailable');
  return body.data;
}

/** The whole new stored file, with every sign-in in it refreshed. */
export async function refreshSignIn(
  value: string,
  o: { fetch: typeof fetch; now: () => Date },
): Promise<{ value: string; expiresAt: string | null }> {
  const entries = readFile(value);
  if (entries === null) throw new PluginError('reauth');
  const next: Entry[] = [];
  let refreshedAny = false;
  let failure: unknown = null;
  for (const entry of entries) {
    if (!entry.active || entry.value.type !== 'oauth' || !isSignIn(entry)) {
      next.push(entry);
      continue;
    }
    let answer: Awaited<ReturnType<typeof refreshed>>;
    try {
      answer = await refreshed(entry.value.refresh, o);
    } catch (err) {
      // A refresh token already rotated is spent: keep going and store what was refreshed. The entry that failed keeps
      // its old value and is tried again at the next refresh.
      failure ??= err;
      next.push(entry);
      continue;
    }
    refreshedAny = true;
    next.push({
      ...entry,
      value: {
        ...entry.value,
        access: answer.access_token,
        refresh: answer.refresh_token ?? entry.value.refresh,
        expires: o.now().getTime() + (answer.expires_in ?? 3600) * 1000,
      },
    });
  }
  if (failure !== null && !refreshedAny) throw failure;
  const file = JSON.stringify(next);
  return { value: file, expiresAt: signInExpiresAt(file) };
}
