import 'reflect-metadata';
import { webcrypto } from 'node:crypto';
import { isIP } from 'node:net';
import * as x509 from '@peculiar/x509';
import type { Clock } from '../clock';

export interface PemPair {
  certPem: string;
  keyPem: string;
}

const MARGIN_MS = 10 * 60_000;
const LEAF_MAX_MS = 24 * 3_600_000;
const ALG = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const SIGN_ALG = { name: 'ECDSA', hash: 'SHA-256' } as const;
const HOST_RE = /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/;
/** The same, with the `_` that some real host names hold. */
const UNDERSCORE_HOST_RE =
  /^(?=.{1,253}$)[A-Za-z0-9_]([A-Za-z0-9_-]*[A-Za-z0-9_])?(\.[A-Za-z0-9_]([A-Za-z0-9_-]*[A-Za-z0-9_])?)*$/;

const crypto = webcrypto as unknown as Crypto;
x509.cryptoProvider.set(crypto);

function toPem(label: string, der: ArrayBuffer): string {
  const b64 = Buffer.from(der)
    .toString('base64')
    .replace(/(.{64})/g, '$1\n');
  return `-----BEGIN ${label}-----\n${b64.replace(/\n$/, '')}\n-----END ${label}-----\n`;
}

function fromPem(pem: string): ArrayBuffer {
  const body = pem.replace(/-----[^-]+-----|\s/g, '');
  const buf = Buffer.from(body, 'base64');
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

function serial(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[0] = (bytes[0] ?? 0) & 0x7f;
  return Buffer.from(bytes).toString('hex');
}

/** A fresh self-signed ECDSA P-256 CA, valid from the clock's now for `validForMs` plus a margin. */
export async function createRunCa(o: { clock: Clock; validForMs: number; name?: string }): Promise<PemPair> {
  const keys = await crypto.subtle.generateKey(ALG, true, ['sign', 'verify']);
  const notBefore = o.clock.now();
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: serial(),
    name: o.name ?? 'CN=Agent Desk run broker CA',
    notBefore,
    notAfter: new Date(notBefore.getTime() + o.validForMs + MARGIN_MS),
    signingAlgorithm: SIGN_ALG,
    keys,
    extensions: [
      new x509.BasicConstraintsExtension(true, 0, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
    ],
  });
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', keys.privateKey);
  return { certPem: cert.toString('pem'), keyPem: toPem('PRIVATE KEY', pkcs8) };
}

/**
 * A leaf for one DNS host, signed by the CA, valid 24 h or until the CA ends. With `anySite` (the run's gateway, which
 * has to tell a tool why any site is blocked) the host may also be an address, or a name with `_`.
 */
export async function issueLeaf(ca: PemPair, host: string, o: { clock: Clock; anySite?: boolean }): Promise<PemPair> {
  const address = o.anySite === true && isIP(host) !== 0;
  if (!address && !(o.anySite === true ? UNDERSCORE_HOST_RE : HOST_RE).test(host))
    throw new Error('issueLeaf: host must be a plain DNS name (no port, no wildcard)');
  const caCert = new x509.X509Certificate(ca.certPem);
  const caKey = await crypto.subtle.importKey('pkcs8', fromPem(ca.keyPem), ALG, false, ['sign']);
  const keys = await crypto.subtle.generateKey(ALG, true, ['sign', 'verify']);
  const notBefore = o.clock.now();
  const notAfter = new Date(Math.min(notBefore.getTime() + LEAF_MAX_MS, caCert.notAfter.getTime()));
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: serial(),
    subject: `CN=${host}`,
    issuer: caCert.subject,
    notBefore,
    notAfter,
    signingAlgorithm: SIGN_ALG,
    publicKey: keys.publicKey,
    signingKey: caKey,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth], false),
      new x509.SubjectAlternativeNameExtension([{ type: address ? 'ip' : 'dns', value: host }], false),
    ],
  });
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', keys.privateKey);
  return { certPem: cert.toString('pem'), keyPem: toPem('PRIVATE KEY', pkcs8) };
}
