import { z } from 'zod';
import { PluginError, type ConnectionContext, type PluginDeps } from '@agentdesk/plugin-sdk';
import type { JiraConfig } from './config';

const PROJECT_KEY = /^[A-Za-z][A-Za-z0-9_]*$/;
const ISSUE_KEY = /^([A-Z][A-Z0-9_]*)-[1-9][0-9]*$/;
const CLOUD_ID = /^[A-Za-z0-9-]+$/;
const SITE_HOST = /^[a-z0-9-]+\.atlassian\.net$/;

export const API_ORIGIN = 'https://api.atlassian.com';

/** Where a request goes and how it is signed. */
export interface Target {
  /** `https://site.atlassian.net`, or `https://api.atlassian.com/ex/jira/<cloudId>` for OAuth. */
  apiBase: string;
  authorization: string;
}

export interface ApiResult {
  status: number;
  headers: Record<string, string>;
  data: unknown;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean>;
  body?: unknown;
}

export const Myself = z.object({ accountId: z.string().min(1), displayName: z.string().min(1) });

const StoredConfig = z.object({ apiBase: z.string(), siteUrl: z.string() });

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
    const retryAfter =
      headers['retry-after'] && Number.isFinite(wait)
        ? new Date(now.getTime() + wait * 1000)
        : new Date(now.getTime() + 60_000);
    return new PluginError('rate_limited', { retryAfter: retryAfter.toISOString(), upstreamStatus });
  }
  // An account without the permission is refused with 403: the owner has to reconnect.
  if (status === 403) return new PluginError('reauth', { upstreamStatus });
  if (status === 404) return new PluginError('not_found', { upstreamStatus });
  if (status === 409) return new PluginError('conflict', { upstreamStatus });
  return new PluginError('unavailable', { upstreamStatus });
}

/** A project key, checked before it is used in a query. Keys come from untrusted input. */
export function projectKey(boardPath: string): string {
  if (!PROJECT_KEY.test(boardPath)) throw new PluginError('not_found');
  return boardPath;
}

/** An issue key (`ABC-12`) that belongs to the given board; a key of another project is not found. */
export function issueKey(boardPath: string, ref: string): string {
  const match = ISSUE_KEY.exec(ref);
  if (!match || match[1] !== projectKey(boardPath)) throw new PluginError('not_found');
  return ref;
}

/** The project key of an issue key, or null for text that is not an issue key. */
export function projectOfIssue(ref: string): string | null {
  return ISSUE_KEY.exec(ref)?.[1] ?? null;
}

/** The origin of an Atlassian Cloud site (`https://name.atlassian.net`), or null for anything else. */
export function parseSite(input: string): string | null {
  const typed = input.trim();
  if (!typed) return null;
  let url: URL;
  try {
    url = new URL(typed.includes('://') ? typed : `https://${typed}`);
  } catch {
    return null;
  }
  const bare = url.pathname === '/' || url.pathname === '';
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || !bare) {
    return null;
  }
  return SITE_HOST.test(url.hostname) ? url.origin : null;
}

/** `https://api.atlassian.com/ex/jira/<cloudId>` for a cloud id Atlassian named, null for anything else. */
export function cloudApiBase(cloudId: string): string | null {
  return CLOUD_ID.test(cloudId) ? `${API_ORIGIN}/ex/jira/${cloudId}` : null;
}

function validApiBase(raw: string): boolean {
  if (parseSite(raw) === raw) return true;
  const prefix = `${API_ORIGIN}/ex/jira/`;
  return raw.startsWith(prefix) && cloudApiBase(raw.slice(prefix.length)) === raw;
}

/** A Jira Cloud REST client over the host's `fetch`: errors as PluginError, hosts pinned to Atlassian. */
export class JiraClient {
  constructor(
    private readonly deps: PluginDeps,
    readonly config: JiraConfig,
  ) {}

  /** The site and signature of a stored connection; one without credentials or with a foreign host is refused. */
  targetFor(ctx: ConnectionContext): { target: Target; siteUrl: string } {
    const stored = StoredConfig.safeParse(ctx.config);
    if (
      !stored.success ||
      !validApiBase(stored.data.apiBase) ||
      parseSite(stored.data.siteUrl) !== stored.data.siteUrl
    ) {
      throw new PluginError('unavailable');
    }
    const { token, email, apiToken } = ctx.credential;
    let authorization: string;
    if (token) authorization = `Bearer ${token}`;
    else if (email && apiToken) authorization = `Basic ${Buffer.from(`${email}:${apiToken}`).toString('base64')}`;
    else throw new PluginError('reauth');
    return { target: { apiBase: stored.data.apiBase, authorization }, siteUrl: stored.data.siteUrl };
  }

  async request(target: Target, method: 'GET' | 'POST', path: string, opts: RequestOptions = {}): Promise<ApiResult> {
    let url: URL;
    try {
      url = new URL(`${target.apiBase}${path}`);
    } catch {
      throw new PluginError('unavailable');
    }
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': 'agent-desk',
      authorization: target.authorization,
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

  async myself(target: Target): Promise<z.infer<typeof Myself>> {
    return this.parse(Myself, (await this.request(target, 'GET', '/rest/api/3/myself')).data);
  }
}
