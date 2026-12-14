import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { cleanupOpenApiDoc } from 'nestjs-zod';
import type { Logger } from 'pino';
import type { FastifyInstance } from 'fastify';
import { PROBLEM_CONTENT_TYPE, ProblemFilter } from './common/problem.filter';
import { pickRequestId, requestContext } from './common/request-context';
import { PinoNestLogger, createLogger } from './common/logger';
import type { SecretStore } from '@agentdesk/core';
import type { Db } from '@agentdesk/db';
import { AppModule } from './app.module';
import { runConnectionOwnershipMigration } from './connections/connection-ownership-migration';
import { runSetupCodeBoot } from './login-methods/setup-code';
import { runPlatformAdminAuditSeed } from './platform/platform-admin-audit-seed';
import { DB } from './db/db.module';
import { SECRET_STORE } from './secrets/secret-store.module';
import { CONFIG, type Config } from './config/config.module';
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
  mountDocs(app, app.get<Config>(CONFIG).NODE_ENV);
}

function mountDocs(app: INestApplication, nodeEnv: Config['NODE_ENV']): void {
  // The spec and UI are served outside production only.
  if (nodeEnv === 'production') return;
  const config = new DocumentBuilder()
    .setTitle('Agent Desk API')
    .setVersion('0.0.0')
    .setOpenAPIVersion('3.1.0')
    .build();
  const document = cleanupOpenApiDoc(SwaggerModule.createDocument(app, config));
  SwaggerModule.setup('api/docs', app, document, { jsonDocumentUrl: 'api/docs/json' });
}

async function defaultBootSteps(d: { db: Db; secrets: SecretStore; log: Logger }): Promise<void> {
  await runConnectionOwnershipMigration(d);
  await runPlatformAdminAuditSeed(d);
  await runSetupCodeBoot(d);
}

/** Steps that must finish before the API serves: the Nest app resolves their dependencies by token. */
export async function runBootSteps(
  app: { get(token: symbol): unknown },
  log: Logger,
  step: (d: { db: Db; secrets: SecretStore; log: Logger }) => Promise<unknown> = defaultBootSteps,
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
  // Postgres "the database system is starting up".
  '57P03',
]);

/** True when the error says the database could not be reached at all (also inside an AggregateError). */
function isUnreachable(err: unknown, depth = 0): boolean {
  if (typeof err !== 'object' || err === null || depth > 5) return false;
  const { code, errors, cause } = err as { code?: unknown; errors?: unknown; cause?: unknown };
  if (typeof code === 'string' && UNREACHABLE_CODES.has(code)) return true;
  if (Array.isArray(errors) && errors.length > 0 && errors.every((e) => isUnreachable(e, depth + 1))) return true;
  // drizzle wraps the driver error: the code is on `.cause`.
  return cause !== undefined && isUnreachable(cause, depth + 1);
}

export interface BootHandle {
  /** Resolves when the steps have finished; rejects on any failure but an unreachable database. */
  ready: Promise<void>;
  isReady(): boolean;
  stop(): void;
}

/**
 * Starts the boot steps without blocking the listen, so liveness never needs a database (the image smoke check). An
 * unreachable database leaves the steps pending and they are retried until it answers; any other failure rejects
 * `ready`, which fails the boot. Pair with `installBootGate` so the other routes wait for the steps.
 */
export function startBootSteps(
  app: { get(token: symbol): unknown },
  log: Logger,
  step?: (d: { db: Db; secrets: SecretStore; log: Logger }) => Promise<unknown>,
  retryMs = 5000,
): BootHandle {
  let done = false;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    const attempt = async (): Promise<void> => {
      if (stopped) return;
      try {
        await runBootSteps(app, log, step);
        done = true;
        resolve();
        return;
      } catch (err) {
        if (!isUnreachable(err)) {
          reject(err);
          return;
        }
        log.warn({ err }, 'database unreachable: boot steps pending, retrying');
      }
      if (!stopped) timer = setTimeout(() => void attempt(), retryMs).unref();
    };
    void attempt();
  });
  // The caller decides what a failure means; this only keeps an unobserved rejection from crashing the process.
  ready.catch(() => undefined);
  return {
    ready,
    isReady: () => done,
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

/**
 * Until the boot steps have finished, every route but /healthz answers 503 problem+json. Liveness never needs the
 * database (the image smoke check); everything else waits for the steps.
 */
export function installBootGate(fastify: FastifyInstance, boot: Pick<BootHandle, 'isReady'>): void {
  fastify.addHook('onRequest', async (req, reply) => {
    if (boot.isReady() || req.url.split('?')[0] === '/healthz') return;
    return reply.code(503).header('content-type', PROBLEM_CONTENT_TYPE).header('retry-after', '5').send({
      type: 'about:blank',
      title: 'Service Unavailable',
      status: 503,
      detail: 'The API is starting up and not ready to serve requests yet.',
      requestId: req.id,
    });
  });
}

export function wireBoot(
  app: { get(token: symbol): unknown; close(): Promise<unknown> },
  fastify: FastifyInstance,
  logger: Logger,
  exit: (code: number) => void,
  step?: (d: { db: Db; secrets: SecretStore; log: Logger }) => Promise<unknown>,
  retryMs?: number,
  closeTimeoutMs = 10_000,
): BootHandle {
  const boot = startBootSteps(app, logger, step, retryMs);
  installBootGate(fastify, boot);
  fastify.addHook('onClose', async () => boot.stop());
  // A step that fails for any reason but an unreachable database fails the boot.
  boot.ready.catch((err: unknown) => {
    logger.error({ err }, 'api: boot step failed');
    // Exit even when closing hangs or fails, so the pod restarts.
    const closed = app.close().then(
      () => undefined,
      () => undefined,
    );
    const giveUp = new Promise<void>((resolve) => setTimeout(resolve, closeTimeoutMs));
    void Promise.race([closed, giveUp]).then(() => exit(1));
  });
  return boot;
}

export async function createApp(): Promise<NestFastifyApplication> {
  const logger = createLogger();
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, createAdapter(), {
    logger: new PinoNestLogger(logger),
  });
  configureApp(app, logger);
  app.enableShutdownHooks();
  wireBoot(app, app.getHttpAdapter().getInstance(), logger, (code) => process.exit(code));
  return app;
}
