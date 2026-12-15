import { Controller, Get, Inject } from '@nestjs/common';
import type { SignInMethodsDto } from '@agentdesk/contracts';
import { AUTH } from './auth';
import type { AuthFacade } from './auth-facade';

/**
 * `GET /api/auth-methods`: the sign-in methods the sign-in page offers. Public (no session yet): its route entry (`auth.methods`) has the
 * `public` kind, which the session guard lets through. It reads no tenant data and returns only ids, display names, plugin ids and logos.
 */
@Controller('api/auth-methods')
export class AuthMethodsController {
  constructor(@Inject(AUTH) private readonly auth: AuthFacade) {}

  @Get()
  async get(): Promise<SignInMethodsDto> {
    await this.auth.refreshIfChanged();
    return {
      setupRequired: this.auth.setupRequired(),
      methods: this.auth.methods().map((m) => ({ id: m.slug, name: m.name, pluginId: m.pluginId, logo: m.logo })),
    };
  }
}
