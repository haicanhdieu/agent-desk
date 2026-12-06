import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto';

export interface FakeOidcKeys {
  /** The public key as a JWKS document. The private half never leaves this closure. */
  jwks(): { keys: Record<string, unknown>[] };
  /** Signs a JWT (RS256) with the boot key. */
  sign(claims: Record<string, unknown>): string;
}

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

/**
 * The dev fake issuer's signing key: generated fresh at boot with node:crypto and kept in memory only, so there is no key
 * file to leak and a restart simply publishes a new key in the JWKS.
 */
export function createFakeOidcKeys(): FakeOidcKeys {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = randomUUID();
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  return {
    jwks: () => ({ keys: [jwk] }),
    sign(claims) {
      const head = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }))}.${b64url(JSON.stringify(claims))}`;
      return `${head}.${b64url(createSign('RSA-SHA256').update(head).sign(privateKey))}`;
    },
  };
}
