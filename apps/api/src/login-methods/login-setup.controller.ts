import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Inject,
  Logger,
  NotFoundException,
  Post,
} from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { routes, type CreateLoginMethodRequest, type LoginMethodDto, type LoginPluginDto } from '@agentdesk/contracts';
import type { SecretStore } from '@agentdesk/core';
import { platformLoginMethods, type Db } from '@agentdesk/db';
import { FORBIDDEN_DETAIL } from '../access/authorize';
import { AUTH } from '../auth/auth';
import { loginMethodSecretName, type AuthFacade } from '../auth/auth-facade';
import { routePath } from '../common/route-path';
import { ZodPipe } from '../common/zod-validation';
import { DB } from '../db/db.module';
import { SECRET_STORE } from '../secrets/secret-store.module';
import { LoginMethodsService } from './login-methods.service';
import { deleteSetupCode, verifySetupCode } from './setup-code';

const log = new Logger('LoginSetup');

const CreateBody = new ZodPipe(routes.loginSetup.create.body);

/**
 * `/api/login-setup/*`: first-run setup, public (no session exists yet) and guarded by the `x-setup-code` header alone.
 * Check order: 404 when any method row exists, 403 for a missing or wrong code (no plugin list, no hint), then validation (422).
 * Touches only the platform-wide login method table; no tenant data.
 */
@Controller()
export class LoginSetupController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(SECRET_STORE) private readonly secrets: SecretStore,
    @Inject(AUTH) private readonly auth: AuthFacade,
    @Inject(LoginMethodsService) private readonly methods: LoginMethodsService,
  ) {}

  @Get(routePath(routes.loginSetup.plugins))
  async plugins(@Headers('x-setup-code') header: string | string[] | undefined): Promise<LoginPluginDto[]> {
    await this.open(header);
    return this.methods.listPlugins();
  }

  @Post(routePath(routes.loginSetup.create))
  async create(
    @Headers('x-setup-code') header: string | string[] | undefined,
    @Body() raw: unknown,
  ): Promise<LoginMethodDto> {
    await this.open(header);
    const body: CreateLoginMethodRequest = CreateBody.transform(raw);
    let written: string | undefined;
    let dto: LoginMethodDto;
    try {
      dto = await this.db.orm.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext('platform_login_methods'))`);
        // a concurrent setup that committed first leaves a row: this one is then as late as any other caller
        if (await this.rowExists(tx)) throw new NotFoundException();
        const created = await this.methods.create(null, body, 'first-run-setup', tx);
        written = created.id;
        return created;
      });
    } catch (error) {
      // The secret was written inside the transaction; a failed commit rolled the row back, so the secret has no method.
      if (written !== undefined) {
        await this.secrets.delete(loginMethodSecretName(written)).catch((dropError: unknown) => {
          log.error(
            `A login method secret was not deleted (${dropError instanceof Error ? dropError.name : 'unknown error'})`,
          );
        });
      }
      throw error;
    }
    // The method is committed: sign-in is rebuilt first, and a failing delete must not turn the 201 into a 500.
    this.auth.invalidate();
    await deleteSetupCode(this.secrets).catch((error: unknown) => {
      log.error(`The setup code could not be deleted (${error instanceof Error ? error.name : 'unknown error'})`);
    });
    return dto;
  }

  /** 404 while a method row exists, then 403 unless the header carries the stored code. */
  private async open(header: string | string[] | undefined): Promise<void> {
    if (await this.rowExists(this.db.orm)) throw new NotFoundException();
    if (!(await verifySetupCode(this.secrets, typeof header === 'string' ? header : undefined))) {
      throw new ForbiddenException(FORBIDDEN_DETAIL);
    }
  }

  private async rowExists(q: Pick<Db['orm'], 'select'>): Promise<boolean> {
    const found = await q.select({ id: platformLoginMethods.id }).from(platformLoginMethods).limit(1);
    return found.length > 0;
  }
}
