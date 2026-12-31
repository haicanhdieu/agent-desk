import type { CompiledAnswerRoute, CompiledRoute, CompiledSwapRoute, Grant } from './grant';

export type RouteMatch =
  | { kind: 'route'; route: CompiledSwapRoute; routes: CompiledSwapRoute[] }
  | { kind: 'answer'; route: CompiledAnswerRoute }
  | { kind: 'refused' }
  | { kind: 'undeclared' };

interface HostPort {
  host: string;
  port: number;
}

/** Lowercases the host; no port means 443. Null for a port that is not a number in range. */
export function hostPort(value: string): HostPort | null {
  const lower = value.toLowerCase();
  const at = lower.lastIndexOf(':');
  if (at === -1) return { host: lower, port: 443 };
  const port = lower.slice(at + 1);
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) return null;
  return { host: lower.slice(0, at), port: Number(port) };
}

/** Decodes one raw path part once; null when it is a bad escape, empty, a dot segment or holds `/`, `\\` or `;`. */
function decodePart(raw: string): string | null {
  let part: string;
  try {
    part = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (part === '' || part === '.' || part === '..') return null;
  if (part.includes('/') || part.includes('\\') || part.includes(';')) return null;
  return part;
}

/**
 * The segments of a request path after dropping the query and percent-decoding each segment once. Null when it
 * cannot be one safe path: no leading slash, an empty segment (double slash), a bad escape, a decoded segment that
 * holds a backslash or semicolon, or a dot segment (`.` or `..`, plain or encoded). The proxy forwards the raw
 * path, so a path is never resolved here: one the matcher and the upstream could read differently is refused.
 *
 * A segment holding `%2F` is one project segment (GitLab's `group%2Fproj`): each part between the escapes is
 * checked as above and the parts are joined with `/`, which no plain segment can hold, so it equals only a template
 * segment built the same way.
 */
export function normalisedSegments(path: string): string[] | null {
  const cut = path.search(/[?#]/);
  const bare = cut === -1 ? path : path.slice(0, cut);
  if (!bare.startsWith('/')) return null;
  if (bare === '/') return [];
  const out: string[] = [];
  for (const raw of bare.slice(1).split('/')) {
    const parts: string[] = [];
    for (const piece of raw.split(/%2f/i)) {
      const part = decodePart(piece);
      if (part === null) return null;
      parts.push(part);
    }
    out.push(parts.join('/'));
  }
  return out;
}

/** What the segment a `/*` stands for may not hold once decoded: the upstream could read it as more than one. */
const NOT_ONE_SEGMENT = /[/%]/;

function pathMatches(templates: string[], method: string, segments: string[]): boolean {
  return templates.some((template) => {
    const wild = template.endsWith('/**');
    const one = template.endsWith('/*');
    // `x/*` is exactly one segment under `x`, such as an id the client chooses, and for reading it only.
    if (one && (method !== 'GET' || NOT_ONE_SEGMENT.test(segments.at(-1) ?? ''))) return false;
    const prefix = template.slice(0, wild ? -3 : one ? -2 : template.length);
    // A bare `/**` or `/*` has no prefix to normalise: it wants no segments before the wildcard.
    const want = (wild || one) && prefix === '' ? [] : normalisedSegments(prefix);
    if (want === null) return false;
    // `x/**` is what lies under `x`, never `x` itself: a repository's own address holds its delete and settings calls.
    // The same holds for a bare `/**`: a route that covers the root names `/` as well.
    if (wild ? segments.length <= want.length : segments.length !== want.length + (one ? 1 : 0)) return false;
    return want.every((s, i) => s === segments[i]);
  });
}

/** The routes of the grant that declare `host` (with its port; none means 443). */
export function routesOnHost(grant: Grant, host: string): CompiledRoute[] {
  const target = hostPort(host);
  if (target === null) return [];
  return grant.routes.filter((r) =>
    r.hosts.some((h) => {
      const hp = hostPort(h);
      return hp !== null && hp.host === target.host && hp.port === target.port;
    }),
  );
}

/**
 * The routes of the grant that cover the request: `route` is the first (the log index) and `routes` lists every
 * one, `routes[0]` being `route`. A host no route declares is `undeclared`; a declared host whose routes do not
 * cover the method or path is `refused`, which means no credential is added to the request.
 */
export function matchRequest(grant: Grant, req: { host: string; method: string; path: string }): RouteMatch {
  const onHost = routesOnHost(grant, req.host);
  if (onHost.length === 0) return { kind: 'undeclared' };
  const segments = normalisedSegments(req.path);
  if (segments === null) return { kind: 'refused' };
  const routes = onHost.filter(
    (r) => (r.methods.length === 0 || r.methods.includes(req.method)) && pathMatches(r.paths, req.method, segments),
  );
  // An answer wins: the request never leaves, so no other route's value goes with it.
  const answer = routes.find((r) => r.answer !== undefined);
  if (answer !== undefined) return { kind: 'answer', route: answer };
  const swaps = routes.filter((r) => r.answer === undefined);
  const [route] = swaps;
  return route === undefined ? { kind: 'refused' } : { kind: 'route', route, routes: swaps };
}
