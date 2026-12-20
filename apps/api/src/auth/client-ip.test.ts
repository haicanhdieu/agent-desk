import { describe, expect, it } from 'vitest';
import { resolveClientIp, trustedProxies } from './client-ip';

const none = trustedProxies([]);
const ingress = trustedProxies(['10.0.0.0/8', 'fd00::/8']);

describe('resolveClientIp', () => {
  it('with no trusted proxy, is the socket address and ignores any forwarded header', () => {
    expect(resolveClientIp('203.0.113.7', '198.51.100.1', none)).toBe('203.0.113.7');
    expect(resolveClientIp('::ffff:203.0.113.7', undefined, none)).toBe('203.0.113.7');
    expect(resolveClientIp('2001:db8::1', '198.51.100.1', none)).toBe('2001:db8::1');
  });

  it('ignores a forwarded header from a caller that is not a trusted proxy', () => {
    expect(resolveClientIp('203.0.113.7', '198.51.100.1', ingress)).toBe('203.0.113.7');
  });

  it('behind a trusted proxy, is the rightmost address that is not a trusted proxy', () => {
    expect(resolveClientIp('10.1.2.3', '198.51.100.1', ingress)).toBe('198.51.100.1');
    // A client-supplied left part cannot win over the address the proxy saw.
    expect(resolveClientIp('10.1.2.3', '1.2.3.4, 198.51.100.1', ingress)).toBe('198.51.100.1');
    expect(resolveClientIp('10.1.2.3', ['1.2.3.4', '198.51.100.1, 10.9.9.9'], ingress)).toBe('198.51.100.1');
    expect(resolveClientIp('fd00::5', '2001:db8::9', ingress)).toBe('2001:db8::9');
  });

  it('stops at a hop that is not an IP, at the nearest address already reached', () => {
    expect(resolveClientIp('10.1.2.3', 'not-an-ip', ingress)).toBe('10.1.2.3');
    expect(resolveClientIp('10.1.2.3', '198.51.100.1, junk, 10.4.4.4', ingress)).toBe('10.4.4.4');
  });

  it('is the trusted proxy itself when the request carries no forwarded client', () => {
    expect(resolveClientIp('10.1.2.3', undefined, ingress)).toBe('10.1.2.3');
    expect(resolveClientIp('10.1.2.3', '10.4.4.4', ingress)).toBe('10.4.4.4');
  });

  it('is undefined only without a socket address', () => {
    expect(resolveClientIp(undefined, '198.51.100.1', ingress)).toBeUndefined();
  });
});
