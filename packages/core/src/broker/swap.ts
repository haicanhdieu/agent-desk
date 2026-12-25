import type { CompiledSwapRoute } from './grant';

type Headers = Record<string, string | string[]>;

const LINE_BREAK = /[\r\n\0]/;

/**
 * Puts the route's real value into the one slot the route names, and only when that slot holds exactly the
 * placeholder (with the route's prefix for a header). Everything else is returned as sent. The input is not changed.
 */
export function swapIntoSlot(
  route: CompiledSwapRoute,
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

function holds(text: string, placeholders: readonly string[]): boolean {
  return placeholders.some((p) => p !== '' && text.includes(p));
}

function headerHolds(value: string, placeholders: readonly string[]): boolean {
  if (holds(value, placeholders)) return true;
  if (!/^basic /i.test(value)) return false;
  return holds(Buffer.from(value.slice(6).trim(), 'base64').toString('utf8'), placeholders);
}

function pairHolds(pair: string, placeholders: readonly string[]): boolean {
  if (holds(pair, placeholders)) return true;
  const plus = pair.replace(/\+/g, ' ');
  try {
    return holds(decodeURIComponent(plus), placeholders);
  } catch {
    // A malformed escape must not hide a placeholder: decode each valid escape on its own.
    return holds(
      plus.replace(/%([0-9a-fA-F]{2})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))),
      placeholders,
    );
  }
}

/**
 * For a request that matches no route: removes every header that holds one of the grant's placeholders (raw, or inside
 * a Basic value) and every raw query pair that holds one. Nothing is added and every other byte stays as sent; the path
 * is never parsed or resolved. The input is not changed.
 */
export function dropPlaceholders(
  req: { headers: Headers; path: string },
  placeholders: readonly string[],
): { headers: Headers; path: string } {
  const headers: Headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const values = Array.isArray(v) ? v : [v];
    if (!values.some((x) => headerHolds(x, placeholders))) headers[k] = v;
  }
  const cut = req.path.indexOf('?');
  if (cut === -1) return { headers, path: req.path };
  const query = req.path.slice(cut + 1);
  const kept = query.split('&').filter((pair) => !pairHolds(pair, placeholders));
  const path = kept.length === 0 ? req.path.slice(0, cut) : `${req.path.slice(0, cut)}?${kept.join('&')}`;
  return { headers, path };
}
