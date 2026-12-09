/** What a provider's redirect handed back: the signed state from the query and the values from the fragment. */
export interface ReturnRequest {
  state: string;
  params: Record<string, string>;
}

/** Which flow a provider's return belongs to: a connection for an org. */
export type ProviderReturnKind = 'connect';

export const isProviderReturnKind = (value: string): value is ProviderReturnKind => value === 'connect';

/** The address bar, a seam so a test sees what is left in it. */
export const addressBar = {
  /** Drops the query and fragment: the signed state and any token must not stay in the address, history or a reload. */
  scrub: (): void => window.history.replaceState(window.history.state, '', window.location.pathname),
};

/**
 * What the provider handed back: the signed `state` (query) and its own values (fragment, e.g. a token). The fragment
 * never reaches a server, so this page is the only place that can read it. `null` when either is missing, which
 * includes a refusal on the provider's side (it comes back with an error and no token).
 */
export function parseReturn(search: string, hash: string): ReturnRequest | null {
  const state = new URLSearchParams(search).get('state');
  if (!state) return null;
  const params = Object.fromEntries(new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash));
  if (!params['token']) return null;
  return { state, params };
}

// Held in memory only, so a second read of the same landing (the page mounts twice in development) still finds the
// values after the address bar was scrubbed. Cleared as soon as the call has an answer.
let held: ReturnRequest | null = null;

/** Reads the return from the address once, scrubs the address, and keeps the values in memory until `forgetReturn`. */
export function takeReturn(): ReturnRequest | null {
  const fresh = parseReturn(window.location.search, window.location.hash);
  if (fresh) {
    held = fresh;
    addressBar.scrub();
  }
  return held;
}

export function forgetReturn(): void {
  held = null;
}

/**
 * The page to show next, as a path and query on this app's own origin. Only those two parts of the API's answer are
 * used, so an answer can never send the person to another site.
 */
export function nextPath(location: string): string {
  const url = new URL(location, window.location.origin);
  return `${url.pathname}${url.search}`;
}
