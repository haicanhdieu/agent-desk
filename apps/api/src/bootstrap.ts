import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { cleanupOpenApiDoc } from 'nestjs-zod';
import type { Logger } from 'pino';
import { ProblemFilter } from './common/problem.filter';
import { pickRequestId, requestContext } from './common/request-context';
import { PinoNestLogger, createLogger } from './common/logger';
import type { SecretStore } from '@agentdesk/core';
import type { Db } from '@agentdesk/db';
import { AppModule } from './app.module';
import { runConnectionOwnershipMigration } from './connections/connection-ownership-migration';
import { DB } from './db/db.module';
import { SECRET_STORE } from './secrets/secret-store.module';
import { captureWebhookRawBody } from './intake/raw-body';

export function createAdapter(): FastifyAdapter {
  return new FastifyAdapter({
    // A caller-supplied id is honoured only when it is short and log-safe.
    requestIdHeader: false,
    genReqId: (req: { headers: Record<string, string | string[] | undefined> }) =>
      pickRequestId(req.headers['x-request-id'], randomUUID),
  });
}

/** Wiring shared by main.ts and the test app: request context, x-request-id, problem filter, OpenAPI docs. */
export function configureApp(app: NestFastifyApplication, logger: Logger): void {
  const fastify = app.getHttpAdapter().getInstance();
  fastify.addHook('onRequest', (req, reply, done) => {
    void reply.header('x-request-id', req.id);
    requestContext.run({ requestId: req.id }, done);
  });
  fastify.addHook('onResponse', (req, reply, done) => {
    logger.info(
      { method: req.method, url: req.url.split('?')[0], status: reply.statusCode, ms: Math.round(reply.elapsedTime) },
      'request',
    );
    done();
  });
  captureWebhookRawBody(fastify);
  app.useGlobalFilters(new ProblemFilter(logger));
  mountDocs(app);
}

function mountDocs(app: INestApplication): void {
  const config = new DocumentBuilder()
    .setTitle('Agent Desk API')
    .setVersion('0.0.0')
    .setOpenAPIVersion('3.1.0')
    .build();
  const document = cleanupOpenApiDoc(SwaggerModule.createDocument(app, config));
  // Public: no session required for the spec or the UI.
  SwaggerModule.setup('api/docs', app, document, { jsonDocumentUrl: 'api/docs/json' });
}

/** Steps that must finish before the API serves: the Nest app resolves their dependencies by token. */
export async function runBootSteps(
  app: { get(token: symbol): unknown },
  log: Logger,
  step: (d: { db: Db; secrets: SecretStore; log: Logger }) => Promise<unknown> = runConnectionOwnershipMigration,
): Promise<void> {
  // Nest providers are registered under these tokens with exactly these types.
  const db = app.get(DB) as Db;
  const secrets = app.get(SECRET_STORE) as SecretStore;
  await step({ db, secrets, log });
}

const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNRESET',
]);

/** True when the error says the database could not be reached at all (also inside an AggregateError). */
function isUnreachable(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const { code, errors } = err as { code?: unknown; errors?: unknown };
  if (typeof code === 'string' && UNREACHABLE_CODES.has(code)) return true;
  return Array.isArray(errors) && errors.length > 0 && errors.every(isUnreachable);
}

/**
 * Runs the boot steps before the API serves. With the database unreachable the API still comes up, so liveness never
 * needs a database (the image smoke check); the steps are then retried until the database answers. Any other failure
 * fails the boot.
 */
export async function runBootStepsOrDefer(
  app: { get(token: symbol): unknown },
  log: Logger,
  step?: (d: { db: Db; secrets: SecretStore; log: Logger }) => Promise<unknown>,
  retryMs = 5000,
): Promise<{ deferred: boolean; stop(): void }> {
  try {
    await runBootSteps(app, log, step);
    return { deferred: false, stop: () => undefined };
  } catch (err) {
    if (!isUnreachable(err)) throw err;
    log.warn({ err }, 'database unreachable: boot steps deferred until it answers');
  }
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const attempt = async (): Promise<void> => {
    if (stopped) return;
    try {
      await runBootSteps(app, log, step);
      log.info('deferred boot steps finished');
      return;
    } catch (err) {
      log.warn({ err }, 'deferred boot steps failed, retrying');
    }
    if (!stopped) timer = setTimeout(() => void attempt(), retryMs).unref();
  };
  timer = setTimeout(() => void attempt(), retryMs).unref();
  return {
    deferred: true,
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

export async function createApp(): Promise<NestFastifyApplication> {
  const logger = createLogger();
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, createAdapter(), {
    logger: new PinoNestLogger(logger),
  });
  configureApp(app, logger);
  app.enableShutdownHooks();
  try {
    const boot = await runBootStepsOrDefer(app, logger);
    app
      .getHttpAdapter()
      .getInstance()
      .addHook('onClose', async () => boot.stop());
  } catch (err) {
    await app.close();
    throw err;
  }
  return app;
}
