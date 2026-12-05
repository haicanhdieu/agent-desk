import { Controller, Get, Inject } from '@nestjs/common';
import type { SignInMethodsDto } from '@agentdesk/contracts';
import { CONFIG, type Config } from '../config/config.module';
import { IDENTITY_PROVIDER_SOURCE, signInMethods, type IdentityProviderSource } from './identity-provider-source';

/**
 * `GET /api/auth-methods`: the sign-in methods the sign-in page offers. Public (no session yet) and allow-listed as one
 * exact path in the session guard. It reads no tenant data and returns only ids and display names.
 */
@Controller('api/auth-methods')
export class AuthMethodsController {
  constructor(
    @Inject(CONFIG) private readonly config: Config,
    @Inject(IDENTITY_PROVIDER_SOURCE) private readonly source: IdentityProviderSource,
  ) {}

  @Get()
  async get(): Promise<SignInMethodsDto> {
    const github = this.config.GITHUB_CLIENT_ID !== undefined && this.config.GITHUB_CLIENT_SECRET !== undefined;
    return signInMethods(github, await this.source.list());
  }
}
