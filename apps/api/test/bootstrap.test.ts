import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { Logger } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { configureApp, createAdapter } from '../src/bootstrap';
import { CONFIG } from '../src/config/config.module';

@Controller()
class PingController {
  @Get('ping')
  ping(): { ok: true } {
    return { ok: true };
  }
}

function pingModule(nodeEnv: 'development' | 'production') {
  @Module({ controllers: [PingController], providers: [{ provide: CONFIG, useValue: { NODE_ENV: nodeEnv } }] })
  class PingModule {}
  return PingModule;
}

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;

async function boot(nodeEnv: 'development' | 'production'): Promise<NestFastifyApplication> {
  const app = await NestFactory.create<NestFastifyApplication>(pingModule(nodeEnv), createAdapter(), { logger: false });
  configureApp(app, log);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

describe('API docs', () => {
  it('serves the docs outside production', async () => {
    const app = await boot('development');
    const res = await app.inject({ method: 'GET', url: '/api/docs/json' });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('does not serve the docs or the spec in production', async () => {
    const app = await boot('production');
    const ui = await app.inject({ method: 'GET', url: '/api/docs' });
    const spec = await app.inject({ method: 'GET', url: '/api/docs/json' });
    expect(ui.statusCode).toBe(404);
    expect(spec.statusCode).toBe(404);
    await app.close();
  });
});
