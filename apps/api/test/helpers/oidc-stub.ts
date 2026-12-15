import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import type { SecretStore } from '@agentdesk/core';
import { platformLoginMethods, type Db } from '@agentdesk/db';

export interface OidcClaims {
  sub: string;
  email: string;
  email_verified: boolean;
  /** The handle the issuer claims for the person; the api keeps it only if it has the dev-login shape. */
  preferred_username?: string;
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
          userinfo_endpoint: `${issuer}/userinfo`,
          id_token_signing_alg_values_supported: ['RS256'],
        });
      }
      if (url === `${issuer}/jwks`) return json({ keys: [jwk] });
      // The login plugin reads the profile from here, so it answers with the claims queued for the sign-in.
      if (url === `${issuer}/userinfo`) {
        if (pending === null) throw new Error('oidc stub: no claims queued');
        return json(pending.claims);
      }
      if (url === `${issuer}/token`) {
        return json({ access_token: 'at', token_type: 'Bearer', expires_in: 600, id_token: idToken() });
      }
      return undefined;
    },
  };
}

export interface SeededLoginMethod {
  pluginId: string;
  slug: string;
  name: string;
  config: Record<string, unknown>;
  /** Stored under the method's secret name; leave it out to seed a method whose secret is missing. */
  clientSecret?: string;
  enabled?: boolean;
}

/**
 * Inserts a login method row and its client secret (named `platform-login-<id>`), as the admin routes do. The running
 * api picks the row up on its next rebuild (`AuthFacade.invalidate()` then `refreshIfChanged()`).
 */
export async function seedLoginMethod(db: Db, secrets: SecretStore, input: SeededLoginMethod): Promise<string> {
  const [row] = await db.orm
    .insert(platformLoginMethods)
    .values({
      pluginId: input.pluginId,
      slug: input.slug,
      name: input.name,
      config: input.config,
      enabled: input.enabled ?? true,
    })
    .returning({ id: platformLoginMethods.id });
  if (row === undefined) throw new Error('seedLoginMethod: the insert returned no row');
  if (input.clientSecret !== undefined)
    await secrets.put(`platform-login-${row.id}`, { clientSecret: input.clientSecret });
  return row.id;
}
