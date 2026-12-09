import { describe, expect, it } from 'vitest';
import { ProblemSchema } from './problem';

describe('ProblemSchema', () => {
  it('keeps the reason of a field error', () => {
    const parsed = ProblemSchema.parse({
      type: 'about:blank',
      title: 'Bad request',
      status: 400,
      errors: [{ pointer: '/boardTriggerMode', detail: 'd', reason: 'no_permission' }],
    });
    expect(parsed.errors?.[0]?.reason).toBe('no_permission');
  });
});
