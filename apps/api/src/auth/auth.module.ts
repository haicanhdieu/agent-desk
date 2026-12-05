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
import { AUTH, createAuth } from './auth';
import { AuthMethodsController } from './auth-methods.controller';
import { AuthController } from './auth.controller';
import { DevLoginController } from './dev-login.controller';
import {
  IDENTITY_PROVIDER_SOURCE,
  configIdentityProviderSource,
  type IdentityProviderSource,
} from './identity-provider-source';
import { OrgDb } from './org-context';
import { SessionGuard } from './session.guard';

@Module({
  controllers: [DevLoginController, FakeOidcController, AuthMethodsController, AuthController],
  providers: [
    {
      provide: IDENTITY_PROVIDER_SOURCE,
      inject: [CONFIG, SECRET_STORE],
      useFactory: (config: Config, secrets: SecretStore): IdentityProviderSource =>
        configIdentityProviderSource(config, secrets),
    },
    {
      provide: AUTH,
      inject: [CONFIG, DB, IDENTITY_PROVIDER_SOURCE],
      // The OIDC client secrets are read once at boot; changing a provider needs a restart.
      useFactory: async (config: Config, db: Db, source: IdentityProviderSource) =>
        createAuth(config, db, await source.list()),
    },
    { provide: LOGGER, useFactory: () => createLogger() },
    { provide: APP_GUARD, useClass: SessionGuard },
    { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
    OrgDb,
  ],
  exports: [AUTH, LOGGER, OrgDb, IDENTITY_PROVIDER_SOURCE],
})
export class AuthModule {}
