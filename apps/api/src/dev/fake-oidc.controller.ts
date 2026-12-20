import { createHash, randomBytes } from 'node:crypto';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  NotFoundException,
  Post,
  Query,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { ZodPipe } from '../common/zod-validation';
import { CONFIG, type Config } from '../config/config.module';
import { createFakeOidcKeys, type FakeOidcKeys } from './fake-oidc-keys';
import { LoopbackOnlyGuard } from './loopback-only.guard';

const TOKEN_TTL_SECONDS = 24 * 60 * 60;
const CODE_TTL_MS = 10 * 60 * 1000;
/** The dev issuer's path prefix; the session guard reads it to leave the issuer's routes public. */
export const DEV_ISSUER_PATH = '/dev/oidc';
const PATH = DEV_ISSUER_PATH;

const AuthorizeQuery = z.object({
  client_id: z.string().min(1).max(200),
  redirect_uri: z.url().max(2000),
  state: z.string().max(2000).optional(),
  nonce: z.string().max(2000).optional(),
  code_challenge: z.string().max(200).optional(),
  code_challenge_method: z.literal('S256').optional(),
  email: z.email().max(200).optional(),
  unverified: z.string().max(10).optional(),
  no_email: z.string().max(10).optional(),
  continue: z.literal('1').optional(),
});

const TokenBody = z.object({
  grant_type: z.literal('authorization_code'),
  code: z.string().min(1).max(200),
  client_id: z.string().max(200).optional(),
  code_verifier: z.string().max(200).optional(),
});

interface PendingCode {
  email: string;
  verified: boolean;
  /** The issuer leaves the email out of the id_token and of userinfo. */
  withoutEmail: boolean;
  clientId: string;
  nonce: string | undefined;
  challenge: string | undefined;
  expiresAt: number;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function oauthError(error: string): BadRequestException {
  return new BadRequestException({ error });
}

/**
 * A fake OpenID Connect issuer for local development and e2e only. It signs in whoever types an email, so it must never
 * be reachable in production: every route answers 404 unless AUTH_DEV_LOGIN is on and NODE_ENV is not production (the
 * config also refuses AUTH_DEV_LOGIN in production), and the signing key is not even generated otherwise. Every route
 * also answers 404 to a client that is not on this machine.
 */
@Controller('dev/oidc')
@UseGuards(LoopbackOnlyGuard)
export class FakeOidcController {
  private readonly enabled: boolean;
  private readonly keys: FakeOidcKeys | undefined;
  private readonly codes = new Map<string, PendingCode>();
  private readonly accessTokens = new Map<string, { claims: Record<string, unknown>; expiresAt: number }>();

  constructor(@Inject(CONFIG) private readonly config: Config) {
    this.enabled = config.AUTH_DEV_LOGIN && config.NODE_ENV !== 'production';
    this.keys = this.enabled ? createFakeOidcKeys() : undefined;
  }

  /** Gate first on every route: when disabled the routes must look absent, whatever the request holds. */
  private signingKeys(): FakeOidcKeys {
    if (!this.enabled || this.keys === undefined) throw new NotFoundException('Not found');
    return this.keys;
  }

  /** The configured dev issuer when the operator named one (its host is what the browser can reach), else the app origin. */
  private issuer(): string {
    return `${this.config.PUBLIC_ORIGIN.replace(/\/+$/, '')}${PATH}`;
  }

  @Get('.well-known/openid-configuration')
  discovery(): Record<string, unknown> & { issuer: string; token_endpoint: string } {
    this.signingKeys();
    const issuer = this.issuer();
    return {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      userinfo_endpoint: `${issuer}/userinfo`,
      jwks_uri: `${issuer}/jwks`,
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
    };
  }

  @Get('jwks')
  jwks(): { keys: Record<string, unknown>[] } {
    return this.signingKeys().jwks();
  }

  @Get('authorize')
  authorize(@Query() rawQuery: unknown, @Res() reply: FastifyReply): void {
    this.signingKeys();
    const query = new ZodPipe(AuthorizeQuery).transform(rawQuery);
    if (new URL(query.redirect_uri).origin !== new URL(this.config.PUBLIC_ORIGIN).origin) {
      throw new BadRequestException('redirect_uri must be on this deployment');
    }
    if (query.continue === '1' && query.email !== undefined) {
      const now = Date.now();
      for (const [code, pending] of this.codes) if (pending.expiresAt < now) this.codes.delete(code);
      const code = randomBytes(24).toString('base64url');
      this.codes.set(code, {
        email: query.email.toLowerCase(),
        verified: query.unverified === undefined,
        withoutEmail: query.no_email !== undefined,
        clientId: query.client_id,
        nonce: query.nonce,
        challenge: query.code_challenge,
        expiresAt: now + CODE_TTL_MS,
      });
      const to = new URL(query.redirect_uri);
      to.searchParams.set('code', code);
      if (query.state !== undefined) to.searchParams.set('state', query.state);
      void reply.status(302).header('location', to.toString()).send();
      return;
    }

    const hidden = Object.entries({
      client_id: query.client_id,
      redirect_uri: query.redirect_uri,
      state: query.state,
      nonce: query.nonce,
      code_challenge: query.code_challenge,
      code_challenge_method: query.code_challenge_method,
      continue: '1',
    })
      .filter((entry): entry is [string, string] => entry[1] !== undefined)
      .map(([k, v]) => `<input type="hidden" name="${k}" value="${escapeHtml(v)}">`)
      .join('');
    void reply
      .type('text/html; charset=utf-8')
      .send(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Dev SSO</title></head><body><h1>Dev SSO</h1>` +
          `<form method="get" action="${PATH}/authorize">${hidden}` +
          `<label>Email <input type="email" name="email" required></label>` +
          `<label><input type="checkbox" name="unverified" value="on"> Email not verified</label>` +
          `<label><input type="checkbox" name="no_email" value="on"> No email in the answer</label>` +
          `<button type="submit">Sign in</button></form></body></html>`,
      );
  }

  @Post('token')
  @HttpCode(200)
  token(@Body() rawBody: unknown): Record<string, unknown> {
    const keys = this.signingKeys();
    const parsed = TokenBody.safeParse(rawBody);
    if (!parsed.success) throw oauthError('invalid_request');
    const body = parsed.data;
    const pending = this.codes.get(body.code);
    // One use: the code is gone whether or not the rest of the request is right.
    this.codes.delete(body.code);
    if (pending === undefined || pending.expiresAt < Date.now()) throw oauthError('invalid_grant');
    if (body.client_id !== undefined && body.client_id !== pending.clientId) throw oauthError('invalid_grant');
    if (pending.challenge !== undefined) {
      const challenge =
        body.code_verifier === undefined ? '' : createHash('sha256').update(body.code_verifier).digest('base64url');
      if (challenge !== pending.challenge) throw oauthError('invalid_grant');
    }
    const now = Math.floor(Date.now() / 1000);
    const local = pending.email.split('@')[0] ?? pending.email;
    const sub = createHash('sha256').update(pending.email).digest('hex').slice(0, 32);
    const idToken = keys.sign({
      iss: this.issuer(),
      aud: pending.clientId,
      sub,
      iat: now,
      exp: now + TOKEN_TTL_SECONDS,
      ...(pending.withoutEmail ? {} : { email: pending.email, email_verified: pending.verified }),
      name: local,
      preferred_username: local,
      ...(pending.nonce === undefined ? {} : { nonce: pending.nonce }),
    });
    const accessToken = randomBytes(16).toString('base64url');
    const nowMs = Date.now();
    for (const [value, entry] of this.accessTokens) if (entry.expiresAt < nowMs) this.accessTokens.delete(value);
    this.accessTokens.set(accessToken, {
      claims: {
        sub,
        ...(pending.withoutEmail ? {} : { email: pending.email, email_verified: pending.verified }),
        name: local,
      },
      expiresAt: nowMs + TOKEN_TTL_SECONDS * 1000,
    });
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: TOKEN_TTL_SECONDS,
      id_token: idToken,
    };
  }

  /** The bearer token's person, as the id_token names them (sub, email, email_verified, name). */
  @Get('userinfo')
  userinfo(@Headers('authorization') authorization: string | undefined): Record<string, unknown> {
    this.signingKeys();
    const match = /^Bearer (.+)$/i.exec(authorization ?? '');
    const entry = match?.[1] === undefined ? undefined : this.accessTokens.get(match[1]);
    if (entry === undefined || entry.expiresAt < Date.now()) throw new UnauthorizedException();
    return entry.claims;
  }
}
