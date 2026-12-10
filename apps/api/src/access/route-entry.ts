import { flattenRoutes, routeAccess, routes, type RouteAccess, type RouteKey } from '@agentdesk/contracts';

export type RouteMatch = { kind: 'route'; key: RouteKey; entry: RouteAccess } | { kind: 'dev' } | { kind: 'unknown' };

/**
 * Registered next to the route table (the provider redirects the browser here after an install). The project is only in
 * the signed state, so the guard needs just the session: the service checks membership and the project-level
 * `connection:create` itself, against the state's org and project.
 */
const INSTALL_CALLBACK: { method: string; url: string; key: RouteKey; entry: RouteAccess } = {
  method: 'GET',
  url: '/api/connections/:provider/callback',
  key: 'projectConnections.requestsCreate',
  entry: { scope: 'user' },
};

const byMethodAndUrl = new Map<string, RouteKey>();
for (const [key, def] of Object.entries(flattenRoutes(routes))) {
  // Keys of the flattened table are exactly the RouteKey union (routeAccess is typed from the same table).
  byMethodAndUrl.set(`${def.method} ${def.path}`, key as RouteKey);
}

/**
 * Looks a route up by HTTP method and the Fastify route url (`req.routeOptions.url`, with `:param` placeholders), never
 * by the concrete request path. HEAD answers from the GET entry (Fastify serves HEAD from the GET handler).
 * Anything under `/dev` is `dev`; anything else with no entry is `unknown` and the guard refuses it.
 */
export function routeEntryFor(method: string, routeUrl: string): RouteMatch {
  if (routeUrl === '/dev' || routeUrl.startsWith('/dev/')) return { kind: 'dev' };
  const upper = method.toUpperCase();
  const lookup = `${upper === 'HEAD' ? 'GET' : upper} ${routeUrl}`;
  if (lookup === `${INSTALL_CALLBACK.method} ${INSTALL_CALLBACK.url}`) {
    return { kind: 'route', key: INSTALL_CALLBACK.key, entry: INSTALL_CALLBACK.entry };
  }
  const key = byMethodAndUrl.get(lookup);
  if (key === undefined) return { kind: 'unknown' };
  return { kind: 'route', key, entry: routeAccess[key] };
}
