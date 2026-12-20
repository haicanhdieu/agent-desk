import { CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

/**
 * True when the address is this machine's own: 127.0.0.0/8, `::1`, or either written as an IPv4-mapped IPv6 address.
 * Anything else, a missing address included, is not.
 */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) return false;
  const a = address.toLowerCase();
  if (a === '::1' || a === '0:0:0:0:0:0:0:1') return true;
  const v4 = a.startsWith('::ffff:') ? a.slice('::ffff:'.length) : a;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

/**
 * Answers 404 unless the TCP peer is this machine, so the dev sign-in routes stay local even when the API listens on
 * every interface. It reads the socket address, never `req.ip` or a forwarded header, which a client can set.
 * Requests the local Vite dev server proxies arrive from loopback and are let through.
 */
@Injectable()
export class LoopbackOnlyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<FastifyRequest>();
    if (!isLoopbackAddress(req.socket.remoteAddress)) throw new NotFoundException('Not found');
    return true;
  }
}
