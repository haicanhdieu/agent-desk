import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto';

export interface OidcClaims {
  sub: string;
  email: string;
  email_verified: boolean;
}

export interface OidcStub {
  issuer: string;
  clientId: string;
  /** The claims the issuer puts in the id_token of the next code exchange, and the nonce the sign-in asked for. */
  next(claims: OidcClaims, nonce: string | null): void;
  /** A fetch that answers the issuer's own urls and returns undefined for any other url. */
  handle(url: string, init?: RequestInit): Response | undefined;
}

const b64 = (v: Buffer | string) => Buffer.from(v).toString('base64url');

/** An in-memory OIDC issuer (discovery, JWKS, token) signing RS256 with node:crypto. No socket, no network. */
export function createOidcStub(issuer: string, clientId: string): OidcStub {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = randomUUID();
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  let pending: { claims: OidcClaims; nonce: string | null } | null = null;
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

  function idToken(): string {
    if (pending === null) throw new Error('oidc stub: no claims queued');
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      iss: issuer,
      aud: clientId,
      iat: now,
      exp: now + 600,
      ...pending.claims,
      ...(pending.nonce === null ? {} : { nonce: pending.nonce }),
    };
    const head = `${b64(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }))}.${b64(JSON.stringify(payload))}`;
    const sig = createSign('RSA-SHA256').update(head).sign(privateKey);
    return `${head}.${b64(sig)}`;
  }

  return {
    issuer,
    clientId,
    next(claims, nonce) {
      pending = { claims, nonce };
    },
    handle(url) {
      if (url === `${issuer}/.well-known/openid-configuration`) {
        return json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          id_token_signing_alg_values_supported: ['RS256'],
        });
      }
      if (url === `${issuer}/jwks`) return json({ keys: [jwk] });
      if (url === `${issuer}/token`) {
        return json({ access_token: 'at', token_type: 'Bearer', expires_in: 600, id_token: idToken() });
      }
      return undefined;
    },
  };
}
