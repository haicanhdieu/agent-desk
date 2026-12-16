import { Inject, Injectable, type PipeTransform, type Type } from '@nestjs/common';
import { AgentDto } from '@agentdesk/contracts';
import type { AgentRegistry } from '@agentdesk/core';
import { AGENT_REGISTRY } from '../plugins/plugins.module';
import { UnprocessableProblemException } from '../common/zod-validation';

const refuse = (detail: string): UnprocessableProblemException =>
  new UnprocessableProblemException('This provider cannot be used', [{ pointer: '/provider', detail }]);

/**
 * Runs before a body's own schema: a `provider` the contract does not name (a Coming-soon name or an unknown one) is
 * 422 on `/provider`, not the generic 400 of an enum miss. One the contract names passes through to the schema; whether
 * its plugin is installed and enabled is the service's question (422 when not installed, 409 when disabled).
 */
export class ProviderPipe<T> implements PipeTransform<unknown, T> {
  constructor(private readonly next: PipeTransform<unknown, T>) {}
  transform(value: unknown): T {
    if (
      typeof value === 'object' &&
      value !== null &&
      'provider' in value &&
      !AgentDto.shape.provider.safeParse(value.provider).success
    ) {
      throw refuse('This provider is not available yet');
    }
    return this.next.transform(value, { type: 'body' });
  }
}

/**
 * For a body that may not set a provider (an update, or the default-agent PUT: the provider is fixed at create). A
 * `provider` that no installed plugin carries (Coming-soon, unknown) is 422 on `/provider`; an installed one reaches the
 * body's own schema, which answers for it.
 */
export function installedProviderPipe<T>(next: PipeTransform<unknown, T>): Type<PipeTransform<unknown, T>> {
  @Injectable()
  class InstalledProviderPipe implements PipeTransform<unknown, T> {
    constructor(@Inject(AGENT_REGISTRY) private readonly registry: AgentRegistry) {}
    transform(value: unknown): T {
      if (
        typeof value === 'object' &&
        value !== null &&
        'provider' in value &&
        (typeof value.provider !== 'string' || !this.registry.get(value.provider))
      ) {
        throw refuse('This provider is not available');
      }
      return next.transform(value, { type: 'body' });
    }
  }
  return InstalledProviderPipe;
}
