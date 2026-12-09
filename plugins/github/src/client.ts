import { createSign } from 'node:crypto';
import { z } from 'zod';
import { PluginError, type ConnectionContext, type PluginDeps } from '@agentdesk/plugin-sdk';

export const API_ORIGIN = 'https://api.github.com';
const OAUTH_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const API_HOST = 'api.github.com';
const TOKEN_SKEW_MS = 60_000;
const DIGITS = /^\d+$/;

/**
 * Who a request is made as: a stored token, a project's own App (signed with its key), or one installation of that App.
 * The App id and key travel in the value, so two connections with different Apps never share a credential.
 */
export type Auth =
  | { kind: 'bearer'; token: string }
  | { kind: 'app'; appId: string; privateKey: string }
  | { kind: 'installation'; id: string; appId: string; privateKey: string };

/** The PEM as a file may hold it: CRLF line ends or no trailing newline are accepted. */
export function normalizePem(pem: string): string {
  return `${pem.replace(/\r\n?/g, '\n').trim()}\n`;
}

export interface ApiResult {
  status: number;
  headers: Record<string, string>;
  data: unknown;
}

export interface RequestOptions {
  query?: Record<string, string | number>;
  body?: unknown;
  headers?: Record<string, string>;
  /** Statuses returned to the caller instead of thrown (for example 304). */
  accept?: readonly number[];
}

const InstallationToken = z.object({ token: z.string().min(1), expires_at: z.string() });
const OAuthTokens = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().optional(),
});
export const GithubUser = z.object({ login: z.string().min(1), id: z.number().int() });

export interface OAuthResult {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: string | null;
}

function lowerHeaders(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  h.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

async function readBody(res: Response): Promise<unknown> {
  try {
    const text = await res.text();
    if (!text) return undefined;
    try {
      const parsed: unknown = JSON.parse(text);
      return parsed;
    } catch {
      return text;
    }
  } catch {
    return undefined;
  }
}

/** Maps an HTTP failure to the SDK's error. Provider text never travels: the message is the code. */
function failure(status: number, headers: Record<string, string>, now: Date): PluginError {
  const upstreamStatus = status;
  if (status === 401) return new PluginError('reauth', { upstreamStatus });
  if (status === 403 || status === 429) {
    const reset = Number(headers['x-ratelimit-reset']);
    if (headers['x-ratelimit-remaining'] === '0' && Number.isFinite(reset) && headers['x-ratelimit-reset']) {
      return new PluginError('rate_limited', { retryAfter: new Date(reset * 1000).toISOString(), upstreamStatus });
    }
    const wait = Number(headers['retry-after']);
    if (headers['retry-after'] && Number.isFinite(wait)) {
      return new PluginError('rate_limited', {
        retryAfter: new Date(now.getTime() + wait * 1000).toISOString(),
        upstreamStatus,
      });
    }
    if (status === 429) {
      return new PluginError('rate_limited', {
        retryAfter: new Date(now.getTime() + 60_000).toISOString(),
        upstreamStatus,
      });
    }
    return new PluginError('reauth', { upstreamStatus });
  }
  if (status === 404) return new PluginError('not_found', { upstreamStatus });
  if (status === 409) return new PluginError('conflict', { upstreamStatus });
  return new PluginError('unavailable', { upstreamStatus });
}

/** Only pagination links on the API origin are followed, so a crafted Link header cannot send a token elsewhere. */
export function sameOriginLink(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.host === API_HOST ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** Validates `owner/name`; repo paths come from untrusted input. */
export function splitRepoPath(repoPath: string): { owner: string; repo: string } {
  const [owner, repo, ...rest] = repoPath.split('/');
  const ok = (s: string | undefined): s is string => !!s && /^[A-Za-z0-9._-]+$/.test(s) && s !== '.' && s !== '..';
  if (!ok(owner) || !ok(repo) || rest.length > 0) throw new PluginError('not_found');
  return { owner, repo };
}

/** A GitHub API client over the host's `fetch`: App JWT, cached installation tokens, errors as PluginError. */
export class GithubClient {
  private readonly installationTokens = new Map<string, { token: string; expiresAt: number }>();

  constructor(private readonly deps: PluginDeps) {}

  /** The App id and key a connection stores; an App connection without them has to be reconnected. */
  private appOf(ctx: ConnectionContext): { appId: string; privateKey: string } {
    const appId = ctx.config.appId;
    const privateKey = ctx.credential.privateKey;
    if (typeof appId !== 'string' || !DIGITS.test(appId) || !privateKey) throw new PluginError('reauth');
    return { appId, privateKey };
  }

  /** A stored token (token connections), else the installation of the connection's own App. */
  authOf(ctx: ConnectionContext): Auth {
    const token = ctx.credential.token;
    if (token) return { kind: 'bearer', token };
    return { kind: 'installation', id: ctx.externalId, ...this.appOf(ctx) };
  }

  /** The connection's App itself, for the calls only the App can make (an installation's own record). */
  appAuthOf(ctx: ConnectionContext): Extract<Auth, { kind: 'app' }> {
    return { kind: 'app', ...this.appOf(ctx) };
  }

  /** @deprecated use authOf; kept for the callers outside this task's files. */
  authFor(ctx: ConnectionContext): Auth {
    return this.authOf(ctx);
  }

  /** A short App JWT. `iat` and `exp` come from the injected clock. */
  appJwt(appId: string, privateKey: string): string {
    if (!DIGITS.test(appId) || !privateKey) throw new PluginError('reauth');
    const iat = Math.floor(this.deps.now().getTime() / 1000);
    const enc = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
    const signingInput = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ iat: iat - 60, exp: iat + 540, iss: appId })}`;
    try {
      const sig = createSign('RSA-SHA256').update(signingInput).sign(normalizePem(privateKey)).toString('base64url');
      return `${signingInput}.${sig}`;
    } catch {
      // A key that cannot sign is the owner's to replace; the key never travels in the error.
      throw new PluginError('reauth');
    }
  }

  private async installationToken(auth: Extract<Auth, { kind: 'installation' }>): Promise<string> {
    const { id } = auth;
    if (!DIGITS.test(id)) throw new PluginError('reauth');
    const cacheKey = `${auth.appId}:${id}`;
    const cached = this.installationTokens.get(cacheKey);
    const now = this.deps.now().getTime();
    if (cached && cached.expiresAt - TOKEN_SKEW_MS > now) return cached.token;
    let res: ApiResult;
    try {
      res = await this.request(
        { kind: 'app', appId: auth.appId, privateKey: auth.privateKey },
        'POST',
        `/app/installations/${id}/access_tokens`,
      );
    } catch (e) {
      // The installation was removed or suspended: the owner has to reconnect.
      if (e instanceof PluginError && e.code === 'not_found') throw new PluginError('reauth', { upstreamStatus: 404 });
      throw e;
    }
    const parsed = InstallationToken.safeParse(res.data);
    if (!parsed.success) throw new PluginError('unavailable');
    const expiresAt = Date.parse(parsed.data.expires_at);
    this.installationTokens.set(cacheKey, {
      token: parsed.data.token,
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : now,
    });
    return parsed.data.token;
  }

  private async bearer(auth: Auth): Promise<string> {
    if (auth.kind === 'bearer') return auth.token;
    if (auth.kind === 'app') return this.appJwt(auth.appId, auth.privateKey);
    return this.installationToken(auth);
  }

  async request(
    auth: Auth,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    target: string,
    opts: RequestOptions = {},
  ): Promise<ApiResult> {
    let url: URL;
    try {
      url = new URL(target.startsWith('https://') ? target : `${API_ORIGIN}${target}`);
    } catch {
      throw new PluginError('unavailable');
    }
    if (url.protocol !== 'https:' || url.host !== API_HOST) throw new PluginError('unavailable');
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'agent-desk',
      authorization: `Bearer ${await this.bearer(auth)}`,
      ...opts.headers,
    };
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await this.deps.fetch(url.toString(), {
        method,
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
    } catch {
      throw new PluginError('unavailable');
    }
    const result: ApiResult = { status: res.status, headers: lowerHeaders(res.headers), data: await readBody(res) };
    if (res.ok || opts.accept?.includes(res.status)) return result;
    throw failure(res.status, result.headers, this.deps.now());
  }

  /** Reads a response body with a schema; a body of the wrong shape is a provider fault. */
  parse<T>(schema: z.ZodType<T>, data: unknown): T {
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new PluginError('unavailable');
    return parsed.data;
  }

  async currentUser(token: string): Promise<{ login: string; id: number }> {
    const res = await this.request({ kind: 'bearer', token }, 'GET', '/user');
    return this.parse(GithubUser, res.data);
  }

  /** Exchanges the GitHub App's installation callback code. GitHub answers 200 with `error` for a refused grant. */
  async oauthExchange(grant: {
    clientId: string;
    clientSecret: string;
    code: string;
    redirectUri: string;
  }): Promise<OAuthResult> {
    const body = {
      client_id: grant.clientId,
      client_secret: grant.clientSecret,
      code: grant.code,
      redirect_uri: grant.redirectUri,
    };
    let res: Response;
    try {
      res = await this.deps.fetch(OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'agent-desk' },
        body: JSON.stringify(body),
      });
    } catch {
      throw new PluginError('unavailable');
    }
    const data = await readBody(res);
    if (res.status >= 500 || res.status === 429) throw new PluginError('unavailable', { upstreamStatus: res.status });
    const parsed = OAuthTokens.safeParse(data);
    if (!res.ok || !parsed.success) throw new PluginError('reauth', { upstreamStatus: res.status });
    const { access_token, refresh_token, expires_in } = parsed.data;
    return {
      accessToken: access_token,
      refreshToken: refresh_token ?? null,
      expiresAt: expires_in ? new Date(this.deps.now().getTime() + expires_in * 1000).toISOString() : null,
    };
  }
}
