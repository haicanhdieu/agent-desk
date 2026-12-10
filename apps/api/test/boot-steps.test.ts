import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from 'pino';
import { installBootGate, startBootSteps, wireBoot } from '../src/bootstrap';

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;
const app = { get: () => ({}) };

function refused(): Error {
  return Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('startBootSteps', () => {
  it('is ready once the step has run', async () => {
    const step = vi.fn().mockResolvedValue(undefined);
    const boot = startBootSteps(app, log, step);
    await boot.ready;
    expect(step).toHaveBeenCalledTimes(1);
    expect(boot.isReady()).toBe(true);
  });

  it('fails the boot when the step throws for any reason but an unreachable database', async () => {
    const boot = startBootSteps(app, log, () => Promise.reject(new Error('copy failed')));
    await expect(boot.ready).rejects.toThrow('copy failed');
    expect(boot.isReady()).toBe(false);
  });

  it('stays pending with the database unreachable, and runs the step once it answers', async () => {
    vi.useFakeTimers();
    const step = vi.fn().mockRejectedValueOnce(refused()).mockRejectedValueOnce(refused()).mockResolvedValue(undefined);
    const boot = startBootSteps(app, log, step, 1000);
    await vi.advanceTimersByTimeAsync(0);
    expect(step).toHaveBeenCalledTimes(1);
    expect(boot.isReady()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(step).toHaveBeenCalledTimes(2);
    expect(boot.isReady()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(step).toHaveBeenCalledTimes(3);
    expect(boot.isReady()).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(step).toHaveBeenCalledTimes(3);
  });

  it('stops retrying when asked to', async () => {
    vi.useFakeTimers();
    const step = vi.fn().mockRejectedValue(refused());
    const boot = startBootSteps(app, log, step, 1000);
    await vi.advanceTimersByTimeAsync(0);
    boot.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(step).toHaveBeenCalledTimes(1);
  });

  it('fails the boot when a retry fails for another reason', async () => {
    vi.useFakeTimers();
    const step = vi.fn().mockRejectedValueOnce(refused()).mockRejectedValueOnce(new Error('boom'));
    const boot = startBootSteps(app, log, step, 1000);
    const failed = expect(boot.ready).rejects.toThrow('boom');
    await vi.advanceTimersByTimeAsync(1000);
    await failed;
    expect(step).toHaveBeenCalledTimes(2);
  });
});

describe('installBootGate', () => {
  async function gatedServer(isReady: () => boolean) {
    const server = Fastify();
    installBootGate(server, { isReady });
    server.get('/healthz', () => ({ status: 'ok' }));
    server.get('/projects', () => ({ items: [] }));
    await server.ready();
    return server;
  }

  it('serves /healthz while the step is pending and the database is unreachable', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const boot = startBootSteps(app, log, () => Promise.reject(refused()), 1000);
    const server = await gatedServer(() => boot.isReady());
    const res = await server.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    expect(boot.isReady()).toBe(false);
    boot.stop();
    await server.close();
  });

  it('answers every other route with 503 problem+json while the step is pending', async () => {
    const server = await gatedServer(() => false);
    const res = await server.inject({ method: 'GET', url: '/projects?x=1' });
    expect(res.statusCode).toBe(503);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.headers['retry-after']).toBe('5');
    expect(res.json()).toMatchObject({ status: 503, title: 'Service Unavailable' });
    expect((await server.inject({ method: 'GET', url: '/nope' })).statusCode).toBe(503);
    expect((await server.inject({ method: 'GET', url: '/healthz?x=1' })).statusCode).toBe(200);
    await server.close();
  });

  it('serves normally after the step completes', async () => {
    const step = vi.fn().mockResolvedValue(undefined);
    const boot = startBootSteps(app, log, step);
    const server = await gatedServer(() => boot.isReady());
    await boot.ready;
    const res = await server.inject({ method: 'GET', url: '/projects' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [] });
    await server.close();
  });
});

describe('wireBoot', () => {
  function wired(
    step: () => Promise<unknown>,
    close: () => Promise<unknown> = () => Promise.resolve(),
    exit = vi.fn(),
  ) {
    const server = Fastify();
    server.get('/healthz', () => ({ status: 'ok' }));
    server.get('/projects', () => ({ items: [] }));
    const boot = wireBoot({ get: () => ({}), close }, server, log, exit, step, 1000, 50);
    return { server, boot, exit };
  }

  it('gates routes with 503 until the step ends, then serves', async () => {
    let release: () => void = () => undefined;
    const { server, boot, exit } = wired(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await server.ready();
    expect((await server.inject({ method: 'GET', url: '/projects' })).statusCode).toBe(503);
    expect((await server.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    release();
    await boot.ready;
    expect((await server.inject({ method: 'GET', url: '/projects' })).statusCode).toBe(200);
    expect(exit).not.toHaveBeenCalled();
    await server.close();
  });

  it('stops retrying when the server closes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const step = vi.fn().mockRejectedValue(refused());
    const { server } = wired(step);
    await server.ready();
    await vi.advanceTimersByTimeAsync(1000);
    const calls = step.mock.calls.length;
    expect(calls).toBeGreaterThan(1);
    await server.close();
    await vi.advanceTimersByTimeAsync(5000);
    expect(step.mock.calls.length).toBe(calls);
  });

  it('closes the app and exits 1 when the step fails for a reason other than an unreachable database', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const { server, boot, exit } = wired(() => Promise.reject(new Error('copy failed')), close);
    await expect(boot.ready).rejects.toThrow('copy failed');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(close).toHaveBeenCalledTimes(1);
    await server.close();
  });

  it('exits 1 even when closing the app hangs', async () => {
    const { server, exit } = wired(
      () => Promise.reject(new Error('copy failed')),
      () => new Promise(() => undefined),
    );
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    await server.close();
  });

  it('treats a wrapped driver error (code on .cause) as unreachable and keeps retrying', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const wrapped = Object.assign(new Error('Failed query'), {
      cause: Object.assign(new Error('starting up'), { code: '57P03' }),
    });
    const { server, exit } = wired(() => Promise.reject(wrapped));
    await server.ready();
    await vi.advanceTimersByTimeAsync(2500);
    expect(exit).not.toHaveBeenCalled();
    await server.close();
  });
});
