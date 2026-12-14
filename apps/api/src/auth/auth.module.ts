import { Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import type { SecretStore } from '@agentdesk/core';
import type { Db } from '@agentdesk/db';
import { AuditInterceptor } from '../audit/audit.interceptor';
import { LOGGER, createLogger } from '../common/logger';
import { CONFIG, type Config } from '../config/config.module';
import { DB } from '../db/db.module';
import { FakeOidcController } from '../dev/fake-oidc.controller';
import { SECRET_STORE } from '../secrets/secret-store.module';
import { AUTH } from './auth';
import { AuthFacade, loginPluginFetch, loginRegistryFor } from './auth-facade';
import { AuthMethodsController } from './auth-methods.controller';
import { AuthController } from './auth.controller';
import { DevLoginController } from './dev-login.controller';
import { OrgDb } from './org-context';
import { SessionGuard } from './session.guard';

@Module({
  controllers: [DevLoginController, FakeOidcController, AuthMethodsController, AuthController],
  providers: [
    {
      // The facade stands in for the better-auth instance (`api`, `handler`) and the public sign-in methods route reads
      // the same instance, so the page never offers a method auth does not serve.
      provide: AUTH,
      inject: [CONFIG, DB, SECRET_STORE, LOGGER],
      useFactory: (config: Config, db: Db, secrets: SecretStore, logger: ReturnType<typeof createLogger>) =>
        AuthFacade.create({
          config,
          db,
          secrets,
          registry: loginRegistryFor(config),
          fetch: loginPluginFetch(config),
          clock: () => Date.now(),
          log: (skipped) => logger.warn(skipped, 'login method left out'),
          onRefreshError: (error) =>
            logger.error({ error: error instanceof Error ? error.name : 'unknown' }, 'login method rebuild failed'),
        }),
    },
    { provide: LOGGER, useFactory: () => createLogger() },
    { provide: APP_GUARD, useClass: SessionGuard },
    { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
    OrgDb,
  ],
  exports: [AUTH, LOGGER, OrgDb],
})
export class AuthModule {}
