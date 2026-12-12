import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { Logger } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configureApp, createAdapter } from '../src/bootstrap';

@Controller()
class PingController {
  @Get('ping')
  ping(): { ok: true } {
    return { ok: true };
  }
}

@Module({ controllers: [PingController] })
class PingModule {}

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;

async function boot(): Promise<NestFastifyApplication> {
  const app = await NestFactory.create<NestFastifyApplication>(PingModule, createAdapter(), { logger: false });
  configureApp(app, log);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

describe('API docs', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('serves the docs outside production', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const app = await boot();
    const res = await app.inject({ method: 'GET', url: '/api/docs/json' });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('does not serve the docs or the spec in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const app = await boot();
    const ui = await app.inject({ method: 'GET', url: '/api/docs' });
    const spec = await app.inject({ method: 'GET', url: '/api/docs/json' });
    expect(ui.statusCode).toBe(404);
    expect(spec.statusCode).toBe(404);
    await app.close();
  });
});
