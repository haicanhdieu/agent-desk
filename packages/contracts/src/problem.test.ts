import { describe, expect, it } from 'vitest';
import { NO_REPOSITORY_PROBLEM_TYPE, ProblemSchema, RUNS_IN_PROGRESS_PROBLEM_TYPE } from './problem';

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

  it('runsInProgress 0 is refused, 2 parses', () => {
    const base = { type: RUNS_IN_PROGRESS_PROBLEM_TYPE, title: 'Runs in progress', status: 409 };
    expect(ProblemSchema.safeParse({ ...base, runsInProgress: 0 }).success).toBe(false);
    expect(ProblemSchema.parse({ ...base, runsInProgress: 2 }).runsInProgress).toBe(2);
    expect(ProblemSchema.safeParse(base).success).toBe(true);
  });

  it('names the runs-in-progress and no-repository problem types', () => {
    expect(RUNS_IN_PROGRESS_PROBLEM_TYPE).toBe('runs-in-progress');
    expect(NO_REPOSITORY_PROBLEM_TYPE).toBe('no-repository');
  });
});
