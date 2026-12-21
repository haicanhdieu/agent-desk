import type { CompiledRoute, Grant } from './grant';

export type RouteMatch = { kind: 'route'; route: CompiledRoute } | { kind: 'refused' } | { kind: 'undeclared' };

interface HostPort {
  host: string;
  port: number;
}

/** Lowercases the host; no port means 443. Null for a port that is not a number in range. */
function hostPort(value: string): HostPort | null {
  const lower = value.toLowerCase();
  const at = lower.lastIndexOf(':');
  if (at === -1) return { host: lower, port: 443 };
  const port = lower.slice(at + 1);
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) return null;
  return { host: lower.slice(0, at), port: Number(port) };
}

/**
 * The segments of a request path after dropping the query and percent-decoding each segment once. Null when it
 * cannot be one safe path: no leading slash, an empty segment (double slash), a bad escape, a decoded segment that
 * holds a slash, backslash or semicolon, or a dot segment (`.` or `..`, plain or encoded). The proxy forwards the
 * raw path, so a path is never resolved here: one the matcher and the upstream could read differently is refused.
 */
function normalisedSegments(path: string): string[] | null {
  const cut = path.search(/[?#]/);
  const bare = cut === -1 ? path : path.slice(0, cut);
  if (!bare.startsWith('/')) return null;
  const out: string[] = [];
  for (const raw of bare.slice(1).split('/')) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (segment === '' || segment === '.' || segment === '..') return null;
    if (segment.includes('/') || segment.includes('\\') || segment.includes(';')) return null;
    out.push(segment);
  }
  return out;
}

function pathMatches(templates: string[], segments: string[]): boolean {
  return templates.some((template) => {
    const wild = template.endsWith('/**');
    const want = normalisedSegments(wild ? template.slice(0, -3) : template);
    if (want === null) return false;
    if (wild ? segments.length < want.length : segments.length !== want.length) return false;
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
 * The first route of the grant that covers the request. A host no route declares is `undeclared`; a declared host
 * whose routes do not cover the method or path is `refused`.
 */
export function matchRequest(grant: Grant, req: { host: string; method: string; path: string }): RouteMatch {
  const onHost = routesOnHost(grant, req.host);
  if (onHost.length === 0) return { kind: 'undeclared' };
  const segments = normalisedSegments(req.path);
  if (segments === null) return { kind: 'refused' };
  const route = onHost.find(
    (r) => (r.methods.length === 0 || r.methods.includes(req.method)) && pathMatches(r.paths, segments),
  );
  return route === undefined ? { kind: 'refused' } : { kind: 'route', route };
}
