// Pod-start check of the agent's custom API address (sourced by no one: entrypoint.sh runs it with node).
// The API checks the address when it is saved, but the agent calls it from this pod, so the name is resolved again here
// and the agent is not started when any answer is a private, loopback, link-local or otherwise non-public address.
// The address arrives in the environment (AGENTDESK_GUARD_URL), never in argv, and is never printed: it may carry a
// credential. Exit codes: 0 allowed (or the name does not resolve now: the agent cannot reach it either, a warning is
// printed), 1 refused. The ranges mirror packages/contracts/src/net.ts (isBlockedIp); the runner image cannot import
// workspace packages, so the classification is written here too and a test pins the same cases.
// A name can still change its answer between this check and the agent's first call (DNS rebinding); only an egress
// rule on the pod closes that window.
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const BLOCKED_V4 = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
];
const BLOCKED_V6 = [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
];

/** @param {string} s @returns {number | null} */
function parseV4(s) {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    n = n * 256 + Number(p);
  }
  return n;
}

/** @param {string} s @returns {number[] | null} eight 16-bit groups */
function parseV6(s) {
  if (!s.includes(':')) return null;
  let text = s;
  const last = text.lastIndexOf(':');
  const tail = text.slice(last + 1);
  if (tail.includes('.')) {
    const v4 = parseV4(tail);
    if (v4 === null) return null;
    text = `${text.slice(0, last + 1)}${Math.floor(v4 / 65536).toString(16)}:${(v4 % 65536).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  /** @param {string} h @returns {number[] | null} */
  const groups = (h) => {
    if (h === '') return [];
    const out = [];
    for (const g of h.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = groups(halves[0] ?? '');
  if (head === null) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const rest = groups(halves[1] ?? '');
  if (rest === null) return null;
  const fill = 8 - head.length - rest.length;
  if (fill < 1) return null;
  return [...head, ...new Array(fill).fill(0), ...rest];
}

/** @param {number} ip @returns {boolean} */
function v4Blocked(ip) {
  return BLOCKED_V4.some(([base, bits]) => {
    const size = 2 ** (32 - Number(bits));
    return Math.floor(ip / size) === Math.floor(Number(parseV4(String(base))) / size);
  });
}

/** @param {number[]} g @returns {boolean} */
function v6Blocked(g) {
  return BLOCKED_V6.some(([base, bits]) => {
    const b = parseV6(String(base)) ?? [];
    let left = Number(bits);
    for (let i = 0; i < 8 && left > 0; i++) {
      const shift = 16 - Math.min(16, left);
      if ((g[i] ?? 0) >> shift !== (b[i] ?? 0) >> shift) return false;
      left -= 16;
    }
    return true;
  });
}

/**
 * True when `address` (as resolved) must not be called. Not an IP at all counts as blocked (fail closed). IPv4 inside
 * IPv6 (mapped, compatible, NAT64) is judged by its IPv4 part.
 * @param {string} address
 * @returns {boolean}
 */
export function isBlockedAddress(address) {
  const bare = address.split('%')[0] ?? '';
  if (isIP(bare) === 0) return true;
  const v4 = parseV4(bare);
  if (v4 !== null) return v4Blocked(v4);
  const g = parseV6(bare);
  if (g === null) return true;
  const zeros = g.slice(0, 5).every((x) => x === 0);
  const nat64 = g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0);
  if ((zeros && (g[5] === 0xffff || g[5] === 0)) || nat64) {
    return v4Blocked((g[6] ?? 0) * 65536 + (g[7] ?? 0));
  }
  return v6Blocked(g);
}

/**
 * @param {string} url the address as saved
 * @param {(host: string) => Promise<{ address: string }[]>} lookup resolves a name to all its addresses
 * @returns {Promise<'ok' | 'blocked' | 'unresolved'>}
 */
export async function checkEndpoint(url, lookup) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return 'blocked';
  }
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host === '' || host === 'localhost' || host.endsWith('.localhost')) return 'blocked';
  if (isIP(host) !== 0) return isBlockedAddress(host) ? 'blocked' : 'ok';
  let answers;
  try {
    answers = await lookup(host);
  } catch {
    return 'unresolved';
  }
  if (answers.length === 0) return 'unresolved';
  return answers.some((a) => isBlockedAddress(a.address)) ? 'blocked' : 'ok';
}

/**
 * Test seam: AGENTDESK_GUARD_RESOLVE is a JSON object {host: [address, ...]} ("*" answers any other name), so tests
 * never touch DNS. Unset in a pod.
 * @param {string} spec
 * @returns {(host: string) => Promise<{ address: string }[]>}
 */
function seamLookup(spec) {
  /** @type {Record<string, string[]>} */
  const map = JSON.parse(spec);
  return async (host) => (map[host] ?? map['*'] ?? []).map((address) => ({ address }));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const url = process.env.AGENTDESK_GUARD_URL ?? '';
  const spec = process.env.AGENTDESK_GUARD_RESOLVE;
  const lookup = spec ? seamLookup(spec) : (/** @type {string} */ host) => dnsLookup(host, { all: true });
  const verdict = await checkEndpoint(url, lookup);
  if (verdict === 'blocked') process.exit(1);
  if (verdict === 'unresolved') console.log('agentdesk: agent address did not resolve at pod start');
}
