import { All, Controller, Inject, NotFoundException, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { CONFIG, type Config } from '../config/config.module';
import { isBlockedAuthPath } from './allowed-paths';
import { AUTH } from './auth';
import { CLIENT_IP_HEADER, resolveClientIp, trustedProxies } from './client-ip';
import type { AuthFacade } from './auth-facade';

const SKIPPED_RESPONSE_HEADERS = new Set(['set-cookie', 'content-length', 'content-encoding', 'transfer-encoding']);

/** Forwards the allow-listed `/auth/*` paths to the better-auth handler (Fetch API Request/Response); every other path is 404. */
@Controller('auth')
export class AuthController {
  private readonly proxies: ReturnType<typeof trustedProxies>;

  constructor(
    @Inject(AUTH) private readonly auth: AuthFacade,
    @Inject(CONFIG) private readonly config: Config,
  ) {
    this.proxies = trustedProxies(config.TRUSTED_PROXY_CIDRS);
  }

  @All('*')
  async handle(@Req() req: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    // Check the normalized pathname (dot segments resolved), the same one better-auth routes on.
    const url = new URL(req.url, this.config.PUBLIC_ORIGIN);
    const path = url.pathname
      .toLowerCase()
      .replace(/\/{2,}/g, '/')
      .replace(/\/+$/, '');
    if (isBlockedAuthPath(path)) throw new NotFoundException('Not found');

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (k === 'content-length' || k === CLIENT_IP_HEADER) continue;
      if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
      else if (v !== undefined) headers.set(k, v);
    }
    // better-auth's rate limits count per client address and read it from this header alone (see auth.ts).
    const clientIp = resolveClientIp(req.socket.remoteAddress, req.headers['x-forwarded-for'], this.proxies);
    if (clientIp !== undefined) headers.set(CLIENT_IP_HEADER, clientIp);
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.body !== undefined && req.body !== null;
    const request = new Request(url, {
      method: req.method,
      headers,
      body: hasBody ? JSON.stringify(req.body) : undefined,
    });
    // Picks up a login method another replica changed before the request is served.
    await this.auth.refreshIfChanged();
    const response = await this.auth.handler(request);

    for (const [k, v] of response.headers) {
      if (!SKIPPED_RESPONSE_HEADERS.has(k)) void reply.header(k, v);
    }
    const cookies = response.headers.getSetCookie();
    if (cookies.length > 0) void reply.header('set-cookie', cookies);
    void reply.status(response.status).send(await response.text());
  }
}
