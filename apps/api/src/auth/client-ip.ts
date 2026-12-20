import { BlockList, isIP } from 'node:net';

/**
 * The header the API sets on every request it hands to better-auth, carrying the client address it resolved. Whatever
 * a client sends under this name is dropped first, and better-auth reads no other header (ADR 0113).
 */
export const CLIENT_IP_HEADER = 'x-agentdesk-client-ip';

/** The trusted reverse proxies, from `TRUSTED_PROXY_CIDRS` (already validated as CIDRs by the config). */
export function trustedProxies(cidrs: readonly string[]): BlockList {
  const list = new BlockList();
  for (const cidr of cidrs) {
    const slash = cidr.lastIndexOf('/');
    const address = plainAddress(cidr.slice(0, slash));
    if (address === undefined) continue;
    list.addSubnet(address, Number(cidr.slice(slash + 1)), isIP(address) === 6 ? 'ipv6' : 'ipv4');
  }
  return list;
}

/** A valid IP with an IPv4-mapped IPv6 address written as IPv4, or undefined when the value is not an IP. */
function plainAddress(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(trimmed)?.[1];
  const address = mapped ?? trimmed;
  return isIP(address) === 0 ? undefined : address;
}

function isTrusted(address: string, proxies: BlockList): boolean {
  return proxies.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

/**
 * The client address of a request: the TCP peer, unless the peer is a trusted proxy, in which case the
 * `X-Forwarded-For` chain is read from the right and the first address that is not a trusted proxy wins. A hop that is
 * not an IP stops the walk at the nearest address already reached, so a client behind a proxy cannot pick an address.
 * Undefined only when the socket has no address.
 */
export function resolveClientIp(
  socketAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
  proxies: BlockList,
): string | undefined {
  const peer = plainAddress(socketAddress);
  if (peer === undefined) return undefined;
  if (!isTrusted(peer, proxies)) return peer;
  const raw = Array.isArray(forwardedFor) ? forwardedFor.join(',') : (forwardedFor ?? '');
  const hops = raw
    .split(',')
    .map((h) => h.trim())
    .filter((h) => h.length > 0);
  let nearest = peer;
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = plainAddress(hops[i]);
    if (hop === undefined) return nearest;
    if (!isTrusted(hop, proxies)) return hop;
    nearest = hop;
  }
  return nearest;
}
