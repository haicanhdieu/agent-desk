import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createProxy, guardedLookup, targetUrl, upstreamHeaders } from '../agents/credential-proxy.mjs';

const SECRET = 'sk-ant-api03-REAL-SECRET-VALUE-0123456789';

describe('credential proxy: target URL', () => {
  const upstream = new URL('https://gateway.example.com/anthropic/');

  it('keeps the upstream host and path prefix and appends the request path and query', () => {
    expect(targetUrl(upstream, '/v1/messages?beta=true')?.href).toBe(
      'https://gateway.example.com/anthropic/v1/messages?beta=true',
    );
    expect(targetUrl(new URL('https://api.anthropic.com'), '/v1/messages')?.href).toBe(
      'https://api.anthropic.com/v1/messages',
    );
  });

  it.each(['//evil.example/x', 'http://evil.example/x', 'evil.example', '', undefined])(
    'refuses %s, so no request can pick another host',
    (path) => {
      expect(targetUrl(upstream, path)).toBeNull();
    },
  );

  it('never lets a path escape to another host', () => {
    expect(targetUrl(upstream, '/@evil.example/x')?.host).toBe('gateway.example.com');
    expect(targetUrl(upstream, '/..%2f..%2f/x')?.host).toBe('gateway.example.com');
  });

  it.each(['/../x', '/v1/../../x', '/%2e%2e/x', '/%2E./x', '/./x', '/..\\x', '/v1/..\\..\\x', '/v1\\x'])(
    'refuses the dot segment in %s, so a path cannot climb out of the upstream prefix',
    (path) => {
      expect(targetUrl(upstream, path)).toBeNull();
    },
  );
});

describe('credential proxy: headers', () => {
  it('drops what the agent sent as a credential and adds the real one', () => {
    const h = upstreamHeaders(
      { 'x-api-key': 'placeholder', authorization: 'Bearer placeholder', host: 'localhost', 'anthropic-version': '1' },
      'x-api-key',
      SECRET,
    );
    expect(h).toEqual({ 'anthropic-version': '1', 'x-api-key': SECRET });
  });

  it('sends a bearer credential as authorization', () => {
    expect(upstreamHeaders({ 'x-api-key': 'p' }, 'bearer', SECRET)).toEqual({ authorization: `Bearer ${SECRET}` });
  });
});

describe('credential proxy: lookup guard', () => {
  it('refuses a name that resolves to loopback', async () => {
    const err = await new Promise<NodeJS.ErrnoException | null>((resolve) =>
      guardedLookup('localhost', {}, (e) => resolve(e)),
    );
    expect(err?.code).toBe('EADDRREFUSED');
  });
});

describe('credential proxy: end to end on loopback', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  });

  const listen = (s: Server): Promise<number> =>
    new Promise((resolve) => {
      servers.push(s);
      s.listen(0, '127.0.0.1', () => resolve((s.address() as AddressInfo).port));
    });

  it('forwards the body and streams the answer, with only the real credential upstream', async () => {
    const seen: { url?: string; headers?: IncomingHttpHeaders; body: string } = { body: '' };
    const upPort = await listen(
      createServer((req, res) => {
        seen.url = req.url;
        seen.headers = req.headers;
        req.on('data', (c: Buffer) => (seen.body += c.toString()));
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('event: a\n\n');
          res.end('event: b\n\n');
        });
      }),
    );
    const proxyPort = await listen(
      createProxy({
        upstream: new URL('https://api.example.com/base'),
        auth: 'x-api-key',
        credential: SECRET,
        // The upstream is a plain loopback server here; the target the proxy chose is kept as the path.
        request: ((url: URL, opts: { method?: string; headers?: Record<string, string> }, cb: never) =>
          httpRequest({ host: '127.0.0.1', port: upPort, path: `${url.pathname}${url.search}`, ...opts }, cb)) as never,
      }),
    );
    const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const r = httpRequest(
        {
          host: '127.0.0.1',
          port: proxyPort,
          method: 'POST',
          path: '/v1/messages?x=1',
          headers: { 'x-api-key': 'placeholder', 'content-type': 'application/json' },
        },
        (res) => {
          let body = '';
          res.on('data', (c: Buffer) => (body += c.toString()));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      r.on('error', reject);
      r.end('{"hello":1}');
    });
    expect(answer).toEqual({ status: 200, body: 'event: a\n\nevent: b\n\n' });
    expect(seen.url).toBe('/base/v1/messages?x=1');
    expect(seen.headers?.['x-api-key']).toBe(SECRET);
    expect(seen.body).toBe('{"hello":1}');
  });

  it('ends the agent response when the upstream answer breaks off, instead of leaving it open', async () => {
    const upPort = await listen(
      createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: a\n\n');
        setTimeout(() => res.socket?.destroy(), 20);
      }),
    );
    const proxyPort = await listen(
      createProxy({
        upstream: new URL('https://api.example.com'),
        auth: 'bearer',
        credential: SECRET,
        request: ((url: URL, opts: { method?: string; headers?: Record<string, string> }, cb: never) =>
          httpRequest({ host: '127.0.0.1', port: upPort, path: `${url.pathname}${url.search}`, ...opts }, cb)) as never,
      }),
    );
    const complete = await new Promise<boolean>((resolve) => {
      const r = httpRequest({ host: '127.0.0.1', port: proxyPort, path: '/v1/x' }, (res) => {
        res.on('data', () => undefined);
        res.on('close', () => resolve(res.complete));
      });
      r.on('error', () => resolve(false));
      r.end();
    });
    expect(complete).toBe(false);
  });

  it('closes the upstream call when the agent aborts mid-answer', async () => {
    let upstreamClosed: () => void = () => undefined;
    const closed = new Promise<void>((resolve) => (upstreamClosed = resolve));
    const upPort = await listen(
      createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: a\n\n');
        res.on('close', upstreamClosed);
      }),
    );
    const proxyPort = await listen(
      createProxy({
        upstream: new URL('https://api.example.com'),
        auth: 'bearer',
        credential: SECRET,
        request: ((url: URL, opts: { method?: string; headers?: Record<string, string> }, cb: never) =>
          httpRequest({ host: '127.0.0.1', port: upPort, path: `${url.pathname}${url.search}`, ...opts }, cb)) as never,
      }),
    );
    await new Promise<void>((resolve) => {
      const r = httpRequest({ host: '127.0.0.1', port: proxyPort, path: '/v1/x' }, (res) => {
        res.on('error', () => undefined);
        res.once('data', () => {
          r.destroy();
          resolve();
        });
      });
      r.on('error', () => undefined);
      r.end();
    });
    await closed;
  });

  it('answers 400 for a target that names another host, and 502 with a fixed text when the upstream fails', async () => {
    const proxyPort = await listen(
      createProxy({
        upstream: new URL('https://api.example.com'),
        auth: 'bearer',
        credential: SECRET,
        lookup: ((_h: string, _o: unknown, cb: (e: Error) => void) => cb(new Error(SECRET))) as never,
      }),
    );
    const get = (path: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const r = httpRequest({ host: '127.0.0.1', port: proxyPort, path }, (res) => {
          let body = '';
          res.on('data', (c: Buffer) => (body += c.toString()));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        });
        r.on('error', reject);
        r.end();
      });
    expect((await get('//evil.example/x')).status).toBe(400);
    const failed = await get('/v1/models');
    expect(failed.status).toBe(502);
    expect(failed.body).not.toContain(SECRET);
  });
});
