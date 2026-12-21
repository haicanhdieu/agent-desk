import type { CompiledRoute } from './grant';

type Headers = Record<string, string | string[]>;

const LINE_BREAK = /[\r\n\0]/;

/**
 * Puts the route's real value into the one slot the route names, and only when that slot holds exactly the
 * placeholder (with the route's prefix for a header). Everything else is returned as sent. The input is not changed.
 */
export function swapIntoSlot(
  route: CompiledRoute,
  req: { headers: Headers; url: URL },
  values: Record<string, string>,
  placeholders: Record<string, string>,
): { headers: Headers; url: URL; swapped: string[] } {
  const headers: Headers = { ...req.headers };
  const url = new URL(req.url.toString());
  const value = values[route.credentialKey];
  const placeholder = placeholders[route.credentialKey];
  const none = { headers, url, swapped: [] as string[] };
  if (value === undefined || placeholder === undefined || placeholder === '') return none;
  const done = { headers, url, swapped: [route.credentialKey] };
  const { attach } = route;

  if (attach.kind === 'query') {
    const entries = [...url.searchParams.entries()];
    if (!entries.some(([k, v]) => k === attach.name && v === placeholder)) return none;
    url.search = new URLSearchParams(
      entries.map(([k, v]): [string, string] => [k, k === attach.name && v === placeholder ? value : v]),
    ).toString();
    return done;
  }

  const name = attach.kind === 'header' ? attach.name.toLowerCase() : 'authorization';
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  const sent = key === undefined ? undefined : headers[key];
  if (key === undefined || typeof sent !== 'string') return none;

  if (attach.kind === 'header') {
    const prefix = attach.prefix ?? '';
    if (sent !== `${prefix}${placeholder}` || LINE_BREAK.test(value)) return none;
    headers[key] = `${prefix}${value}`;
    return done;
  }

  if (!sent.startsWith('Basic ')) return none;
  const decoded = Buffer.from(sent.slice(6), 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon === -1 || decoded.slice(colon + 1) !== placeholder) return none;
  const user = attach.username ?? decoded.slice(0, colon);
  headers[key] = `Basic ${Buffer.from(`${user}:${value}`, 'utf8').toString('base64')}`;
  return done;
}
