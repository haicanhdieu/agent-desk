import type { FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';
import type { Auth } from '../auth/auth';
import type { Config } from '../config/config.module';
import { TerminalGateway } from './terminal.gateway';
import { runTarget } from './terminal-targets';

const PUBLIC_ORIGIN = 'https://desk.example.com';

const gatewayWith = (): TerminalGateway => {
  const auth = { api: { getSession: async () => null } } as unknown as Auth;
  const config = { PUBLIC_ORIGIN, TERMINAL_LEASE_INTERVAL_MS: 1000 } as unknown as Config;
  return new TerminalGateway({} as never, auth, {} as never, config, {} as never, {} as never);
};

const authorize = (origin: string | undefined, cookie = 'session=abc') => {
  const req = { headers: { cookie, ...(origin === undefined ? {} : { origin }) } } as unknown as FastifyRequest;
  return gatewayWith()['authorize'](
    req,
    runTarget(async () => true, '/x'),
    'run-1',
    undefined,
  );
};

describe('terminal upgrade Origin', () => {
  it('refuses a cookie-authenticated upgrade with no Origin', async () => {
    await expect(authorize(undefined)).resolves.toMatchObject({ ok: false, why: 'origin' });
  });

  it('refuses an Origin that is not PUBLIC_ORIGIN', async () => {
    await expect(authorize('https://evil.example')).resolves.toMatchObject({ ok: false, why: 'origin' });
  });

  it('lets a matching Origin through to the session check', async () => {
    await expect(authorize(PUBLIC_ORIGIN)).resolves.toMatchObject({ ok: false, why: 'no-session' });
  });
});
