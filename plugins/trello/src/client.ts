import { z } from 'zod';
import { PluginError, type ConnectionContext, type PluginDeps } from '@agentdesk/plugin-sdk';
import type { TrelloConfig } from './config';

const API_BASE = 'https://api.trello.com/1';
const AUTHORIZE_URL = 'https://trello.com/1/authorize';
const ID = /^[A-Za-z0-9]{1,64}$/;
const SHORT_ID = /^[0-9]{1,9}$/;

export interface ApiResult {
  status: number;
  headers: Record<string, string>;
  data: unknown;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean>;
  body?: unknown;
}

/** The API key and member token a request is made with. */
export interface TrelloAuth {
  apiKey: string;
  token: string;
}

export const TrelloMember = z.object({
  id: z.string().min(1),
  username: z.string().min(1),
});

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
  if (status === 401 || status === 403) return new PluginError('reauth', { upstreamStatus });
  if (status === 429) {
    const wait = Number(headers['retry-after']);
    const retryAfter = new Date(now.getTime() + (headers['retry-after'] && Number.isFinite(wait) ? wait : 60) * 1000);
    return new PluginError('rate_limited', { retryAfter: retryAfter.toISOString(), upstreamStatus });
  }
  if (status === 404) return new PluginError('not_found', { upstreamStatus });
  if (status === 409) return new PluginError('conflict', { upstreamStatus });
  return new PluginError('unavailable', { upstreamStatus });
}

/** A board id or short link from untrusted input, checked before it becomes a URL segment. */
export function boardSegment(boardPath: string): string {
  if (!ID.test(boardPath)) throw new PluginError('not_found');
  return boardPath;
}

/** A card short id (the number Trello shows) from untrusted input. */
export function cardShortId(ref: string): string {
  if (!SHORT_ID.test(ref)) throw new PluginError('not_found');
  return ref;
}

/** A Trello REST client over the host's `fetch`: the credential rides in a header, errors are PluginError. */
export class TrelloClient {
  constructor(
    private readonly deps: PluginDeps,
    readonly config: TrelloConfig,
  ) {}

  /** The host's logger, for plugin parts that report a condition (never ticket text). */
  get log(): PluginDeps['log'] {
    return this.deps.log;
  }

  /** The deployment's API key, or `unavailable` when the Power-Up is not configured. */
  deploymentKey(): string {
    if (!this.config.apiKey) throw new PluginError('unavailable');
    return this.config.apiKey;
  }

  /** The stored key and token of a connection; a connection without them has to be reconnected. */
  authFor(ctx: ConnectionContext): TrelloAuth {
    const { apiKey, token } = ctx.credential;
    const key = apiKey || this.config.apiKey;
    if (!key || !token) throw new PluginError('reauth');
    return { apiKey: key, token };
  }

  async request(auth: TrelloAuth, method: 'GET' | 'POST', path: string, opts: RequestOptions = {}): Promise<ApiResult> {
    const url = new URL(`${API_BASE}${path}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': 'agent-desk',
      authorization: `OAuth oauth_consumer_key="${auth.apiKey}", oauth_token="${auth.token}"`,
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

  async currentMember(auth: TrelloAuth): Promise<z.infer<typeof TrelloMember>> {
    const res = await this.request(auth, 'GET', '/members/me', { query: { fields: 'id,username' } });
    return this.parse(TrelloMember, res.data);
  }

  /**
   * Trello's authorization page for the deployment's key. Trello hands the token back in the fragment of the return
   * URL, so the page behind `redirectUri` passes it on to the callback as the `token` parameter.
   */
  authorizeUrl(i: { state: string; redirectUri: string; scope: 'read' | 'read,write'; expiration: string }): string {
    let back: URL;
    try {
      back = new URL(i.redirectUri);
    } catch {
      throw new PluginError('unavailable');
    }
    back.searchParams.set('state', i.state);
    const url = new URL(AUTHORIZE_URL);
    url.searchParams.set('key', this.deploymentKey());
    url.searchParams.set('name', 'Agent Desk');
    url.searchParams.set('response_type', 'token');
    url.searchParams.set('callback_method', 'fragment');
    url.searchParams.set('scope', i.scope);
    url.searchParams.set('expiration', i.expiration);
    url.searchParams.set('return_url', back.toString());
    return url.toString();
  }
}
