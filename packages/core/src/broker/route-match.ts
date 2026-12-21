import type { CompiledRoute, Grant } from './grant';

export type RouteMatch = { kind: 'route'; route: CompiledRoute } | { kind: 'refused' } | { kind: 'undeclared' };

/** Task 4 replaces this. */
export function matchRequest(_grant: Grant, _req: { host: string; method: string; path: string }): RouteMatch {
  throw new Error('not implemented: replaced by Task 4');
}
