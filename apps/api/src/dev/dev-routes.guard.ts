import { CanActivate, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { CONFIG, type Config } from '../config/config.module';

/** Dev routes exist only when `PROVIDER_PLUGINS` names a fake plugin, and never in production. */
export function devRoutesEnabled(config: Pick<Config, 'PROVIDER_PLUGINS' | 'NODE_ENV'>): boolean {
  return config.PROVIDER_PLUGINS.some((id) => id.startsWith('fake')) && config.NODE_ENV !== 'production';
}

/** Answers 404 before any input is read when the dev routes are off. Runs after the session guard. */
@Injectable()
export class DevRoutesGuard implements CanActivate {
  constructor(@Inject(CONFIG) private readonly config: Config) {}

  canActivate(): boolean {
    if (!devRoutesEnabled(this.config)) throw new NotFoundException('Not found');
    return true;
  }
}
