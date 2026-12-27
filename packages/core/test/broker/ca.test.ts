import { X509Certificate } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createRunCa, issueLeaf } from '../../src/broker';

const NOW = new Date('2026-12-20T10:00:00.000Z');
const clock = { now: () => NOW };
const HOUR = 3_600_000;

describe('broker per-run CA', () => {
  it('verifies a leaf against its own CA', async () => {
    const ca = await createRunCa({ clock, validForMs: 2 * HOUR });
    const leaf = await issueLeaf(ca, 'api.example.com', { clock });
    const caCert = new X509Certificate(ca.certPem);
    expect(new X509Certificate(leaf.certPem).verify(caCert.publicKey)).toBe(true);
  });

  it('does not verify a leaf against another run CA', async () => {
    const a = await createRunCa({ clock, validForMs: HOUR });
    const b = await createRunCa({ clock, validForMs: HOUR });
    const leaf = await issueLeaf(a, 'api.example.com', { clock });
    expect(new X509Certificate(leaf.certPem).verify(new X509Certificate(b.certPem).publicKey)).toBe(false);
  });

  // Two authorities of one name in one trust bundle confuse some TLS libraries; the broker gate names its own.
  it('takes another name, which its leaves carry as issuer', async () => {
    const ca = await createRunCa({ clock, validForMs: HOUR, name: 'CN=Another authority' });
    const leaf = await issueLeaf(ca, 'api.example.com', { clock });
    expect(new X509Certificate(ca.certPem).subject).toBe('CN=Another authority');
    expect(new X509Certificate(leaf.certPem).issuer).toBe('CN=Another authority');
  });

  it('uses P-256 keys and a CA basic constraint', async () => {
    const ca = await createRunCa({ clock, validForMs: HOUR });
    const leaf = await issueLeaf(ca, 'api.example.com', { clock });
    for (const p of [ca, leaf]) {
      const c = new X509Certificate(p.certPem);
      expect(c.publicKey.asymmetricKeyType).toBe('ec');
      expect(c.publicKey.asymmetricKeyDetails?.namedCurve).toBe('prime256v1');
    }
    expect(new X509Certificate(ca.certPem).ca).toBe(true);
    expect(new X509Certificate(leaf.certPem).ca).toBe(false);
  });

  it('takes validity from the injected clock', async () => {
    const ca = await createRunCa({ clock, validForMs: 2 * HOUR });
    const c = new X509Certificate(ca.certPem);
    expect(new Date(c.validFrom).getTime()).toBe(NOW.getTime());
    expect(new Date(c.validTo).getTime()).toBe(NOW.getTime() + 2 * HOUR + 10 * 60_000);
  });

  it('caps a leaf at 24 hours or the CA end, whichever is first', async () => {
    const long = await createRunCa({ clock, validForMs: 48 * HOUR });
    const l1 = new X509Certificate((await issueLeaf(long, 'a.example.com', { clock })).certPem);
    expect(new Date(l1.validTo).getTime()).toBe(NOW.getTime() + 24 * HOUR);
    const short = await createRunCa({ clock, validForMs: HOUR });
    const l2 = new X509Certificate((await issueLeaf(short, 'a.example.com', { clock })).certPem);
    expect(new Date(l2.validTo).getTime()).toBe(NOW.getTime() + HOUR + 10 * 60_000);
  });

  it('puts exactly the host in the SAN', async () => {
    const ca = await createRunCa({ clock, validForMs: HOUR });
    const leaf = new X509Certificate((await issueLeaf(ca, 'api.example.com', { clock })).certPem);
    expect(leaf.subjectAltName).toBe('DNS:api.example.com');
  });

  it.each(['api.example.com:443', '*.example.com', '', 'a b.com'])('refuses host %j', async (host) => {
    const ca = await createRunCa({ clock, validForMs: HOUR });
    await expect(issueLeaf(ca, host, { clock })).rejects.toThrow(/host/i);
    await expect(issueLeaf(ca, host, { clock, anySite: true })).rejects.toThrow(/host/i);
  });

  it.each([
    ['93.184.216.34', 'IP Address:93.184.216.34'],
    ['2001:db8::1', 'IP Address:2001:DB8:0:0:0:0:0:1'],
    ['my_host.example.com', 'DNS:my_host.example.com'],
  ])('issues a leaf for %s only for any site', async (host, san) => {
    const ca = await createRunCa({ clock, validForMs: HOUR });
    const leaf = new X509Certificate((await issueLeaf(ca, host, { clock, anySite: true })).certPem);
    expect(leaf.subjectAltName).toBe(san);
  });

  // What the broker accepts: a plain DNS name; an address stays a DNS name for it.
  it.each(['2001:db8::1', 'my_host.example.com'])('refuses %s by default', async (host) => {
    const ca = await createRunCa({ clock, validForMs: HOUR });
    await expect(issueLeaf(ca, host, { clock })).rejects.toThrow(/host/i);
  });
});
