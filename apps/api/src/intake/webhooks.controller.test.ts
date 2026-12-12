import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SECRET_STORE } from '../secrets/secret-store.module';
import { CONFIG, type Config } from '../config/config.module';
import { PLUGIN_HOST } from '../providers/plugin-host.module';
import { IntakeService } from './intake.service';
import { WebhooksController } from './webhooks.controller';

/** A host whose every provider has a webhook part that refuses the signature, and an intake that must never run. */
async function build(config: Pick<Config, 'NODE_ENV' | 'PROVIDER_PLUGINS'>) {
  const verifyWebhook = vi.fn().mockResolvedValue('invalid');
  const process = vi.fn();
  const host = { registry: { get: () => ({ runtime: () => ({ webhook: { verifyWebhook } }) }) } };
  const moduleRef = await Test.createTestingModule({
    controllers: [WebhooksController],
    providers: [
      { provide: IntakeService, useValue: { process } },
      { provide: PLUGIN_HOST, useValue: host },
      { provide: SECRET_STORE, useValue: {} },
      { provide: CONFIG, useValue: config },
    ],
  }).compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return { app, verifyWebhook, process };
}

let open: NestFastifyApplication | undefined;
afterEach(async () => {
  await open?.close();
  open = undefined;
});

describe('the deployment-wide webhook route', () => {
  it('is not served in production, and verifies nothing there', async () => {
    const b = await build({ NODE_ENV: 'production', PROVIDER_PLUGINS: ['fake-board'] });
    open = b.app;
    const post = await b.app.inject({
      method: 'POST',
      url: '/webhooks/fake',
      payload: '{}',
      headers: { 'content-type': 'application/json' },
    });
    expect(post.statusCode).toBe(404);
    const head = await b.app.inject({ method: 'HEAD', url: '/webhooks/fake' });
    expect(head.statusCode).toBe(404);
    expect(b.verifyWebhook).not.toHaveBeenCalled();
    expect(b.process).not.toHaveBeenCalled();
  });

  it('is not served when no fake plugin is installed', async () => {
    const b = await build({ NODE_ENV: 'development', PROVIDER_PLUGINS: ['github-board'] });
    open = b.app;
    const post = await b.app.inject({
      method: 'POST',
      url: '/webhooks/github',
      payload: '{}',
      headers: { 'content-type': 'application/json' },
    });
    expect(post.statusCode).toBe(404);
    expect(b.verifyWebhook).not.toHaveBeenCalled();
  });

  it('still answers the HEAD probe in dev', async () => {
    const b = await build({ NODE_ENV: 'development', PROVIDER_PLUGINS: ['fake-board'] });
    open = b.app;
    const head = await b.app.inject({ method: 'HEAD', url: '/webhooks/fake' });
    expect(head.statusCode).toBe(200);
  });
});
