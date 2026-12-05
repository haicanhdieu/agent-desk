export interface RecordedExchange {
  method: string;
  url: string | RegExp;
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function matches(pattern: string | RegExp, url: string): boolean {
  return typeof pattern === 'string' ? pattern === url : pattern.test(url);
}

/**
 * A `fetch` that answers from recorded exchanges (same method and url, reusable) and never touches the network.
 * A request with no exchange gets a 404 and is listed by `unmatched()` as `METHOD url`.
 */
export function recordedTransport(exchanges: RecordedExchange[]): { fetch: typeof fetch; unmatched(): string[] } {
  const misses: string[] = [];
  const fakeFetch: typeof fetch = (input, init) => {
    const url = requestUrl(input);
    const method = (
      init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')
    ).toUpperCase();
    const hit = exchanges.find((e) => e.method.toUpperCase() === method && matches(e.url, url));
    if (!hit) {
      misses.push(`${method} ${url}`);
      return Promise.resolve(new Response('', { status: 404 }));
    }
    const body = hit.body === undefined ? '' : typeof hit.body === 'string' ? hit.body : JSON.stringify(hit.body);
    return Promise.resolve(new Response(body, { status: hit.status, headers: hit.headers }));
  };
  return { fetch: fakeFetch, unmatched: () => [...misses] };
}
