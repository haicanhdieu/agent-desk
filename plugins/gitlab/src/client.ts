import { z } from 'zod';
import { PluginError, type ConnectionContext, type PluginDeps } from '@agentdesk/plugin-sdk';
import type { GitlabConfig } from './config';

const MAX_PAGES = 10;
const SEGMENT = /^[A-Za-z0-9._-]+$/;

export interface ApiResult {
  status: number;
  headers: Record<string, string>;
  data: unknown;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean>;
  body?: unknown;
}

const OAuthTokens = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().optional(),
});
export const GitlabUser = z.object({
  id: z.number().int(),
  username: z.string().min(1),
  bot: z.boolean().optional(),
});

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
  if (status === 429) {
    const wait = Number(headers['retry-after']);
    const reset = Number(headers['ratelimit-reset']);
    const retryAfter =
      headers['retry-after'] && Number.isFinite(wait)
        ? new Date(now.getTime() + wait * 1000)
        : headers['ratelimit-reset'] && Number.isFinite(reset)
          ? new Date(reset * 1000)
          : new Date(now.getTime() + 60_000);
    return new PluginError('rate_limited', { retryAfter: retryAfter.toISOString(), upstreamStatus });
  }
  // A token that lacks the scope or the role is refused with 403: the owner has to reconnect.
  if (status === 403) return new PluginError('reauth', { upstreamStatus });
  if (status === 404) return new PluginError('not_found', { upstreamStatus });
  if (status === 409) return new PluginError('conflict', { upstreamStatus });
  return new PluginError('unavailable', { upstreamStatus });
}

/** `group/sub/project` as one URL path segment. Paths come from untrusted input, so each part is checked. */
export function projectSegment(projectPath: string): string {
  const parts = projectPath.split('/');
  if (parts.length < 2 || !parts.every((p) => SEGMENT.test(p) && p !== '.' && p !== '..')) {
    throw new PluginError('not_found');
  }
  return encodeURIComponent(parts.join('/'));
}

/** A GitLab REST client over the host's `fetch`: bearer tokens, `x-next-page` paging, errors as PluginError. */
export class GitlabClient {
  constructor(
    private readonly deps: PluginDeps,
    readonly config: GitlabConfig,
  ) {}

  /** The stored token of a connection; a connection without one has to be reconnected. */
  tokenFor(ctx: ConnectionContext): string {
    const token = ctx.credential.token;
    if (!token) throw new PluginError('reauth');
    return token;
  }

  async request(token: string, method: 'GET' | 'POST', path: string, opts: RequestOptions = {}): Promise<ApiResult> {
    let url: URL;
    try {
      url = new URL(`${this.config.baseUrl}/api/v4${path}`);
    } catch {
      throw new PluginError('unavailable');
    }
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': 'agent-desk',
      authorization: `Bearer ${token}`,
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
    if (res.ok) return result;
    throw failure(res.status, result.headers, this.deps.now());
  }

  /** Reads a response body with a schema; a body of the wrong shape is a provider fault. */
  parse<T>(schema: z.ZodType<T>, data: unknown): T {
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new PluginError('unavailable');
    return parsed.data;
  }

  /** Every page of a list (at most MAX_PAGES), following the page number GitLab names in `x-next-page`. */
  async getPages<T>(
    token: string,
    path: string,
    query: Record<string, string | number | boolean>,
    schema: z.ZodType<T[]>,
  ): Promise<T[]> {
    const out: T[] = [];
    let page: number | null = 1;
    for (let i = 0; i < MAX_PAGES && page !== null; i++) {
      const res: ApiResult = await this.request(token, 'GET', path, { query: { ...query, page } });
      out.push(...this.parse(schema, res.data));
      const next = Number(res.headers['x-next-page']);
      page = res.headers['x-next-page'] && Number.isInteger(next) && next > page ? next : null;
    }
    return out;
  }

  async currentUser(token: string): Promise<z.infer<typeof GitlabUser>> {
    const res = await this.request(token, 'GET', '/user');
    return this.parse(GitlabUser, res.data);
  }

  /** GitLab's authorization page for the deployment's OAuth application. */
  authorizeUrl(i: { state: string; redirectUri: string; scope: string }): string {
    const { clientId } = this.oauthClient();
    const url = new URL(`${this.config.baseUrl}/oauth/authorize`);
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', i.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('state', i.state);
    url.searchParams.set('scope', i.scope);
    return url.toString();
  }

  /** The OAuth application of the deployment, or `unavailable` when it is not configured. */
  oauthClient(): { clientId: string; clientSecret: string } {
    const { clientId, clientSecret } = this.config;
    if (!clientId || !clientSecret) throw new PluginError('unavailable');
    return { clientId, clientSecret };
  }

  /** Exchanges an authorization code or a refresh token (GitLab rotates the refresh token on every use). */
  async oauthExchange(grant: { code: string; redirectUri: string } | { refreshToken: string }): Promise<OAuthResult> {
    const { clientId, clientSecret } = this.oauthClient();
    const body =
      'code' in grant
        ? {
            client_id: clientId,
            client_secret: clientSecret,
            code: grant.code,
            grant_type: 'authorization_code',
            redirect_uri: grant.redirectUri,
          }
        : {
            client_id: clientId,
            client_secret: clientSecret,
            grant_type: 'refresh_token',
            refresh_token: grant.refreshToken,
          };
    let res: Response;
    try {
      res = await this.deps.fetch(`${this.config.baseUrl}/oauth/token`, {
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
