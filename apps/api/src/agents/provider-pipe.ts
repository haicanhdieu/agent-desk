import type { PipeTransform } from '@nestjs/common';
import { AgentDto } from '@agentdesk/contracts';
import { UnprocessableProblemException } from '../common/zod-validation';

/**
 * Runs before a body's own schema: a `provider` the contract does not name (a Coming-soon name or an unknown one) is
 * 422 on `/provider`, not the generic 400 of an enum miss. One the contract names passes through to the schema; whether
 * its plugin is installed and enabled is the service's question (422 when not installed, 409 when disabled).
 */
export class ProviderPipe<T> implements PipeTransform<unknown, T> {
  /** `fixed`: the body may not carry a provider at all (an agent's provider is set at create), so any value is 422. */
  constructor(
    private readonly next: PipeTransform<unknown, T>,
    private readonly fixed = false,
  ) {}
  transform(value: unknown): T {
    if (
      typeof value === 'object' &&
      value !== null &&
      'provider' in value &&
      (this.fixed || !AgentDto.shape.provider.safeParse(value.provider).success)
    ) {
      throw new UnprocessableProblemException('This provider cannot be used', [
        {
          pointer: '/provider',
          detail: this.fixed ? 'The provider of an agent cannot be changed' : 'This provider is not available yet',
        },
      ]);
    }
    return this.next.transform(value, { type: 'body' });
  }
}
