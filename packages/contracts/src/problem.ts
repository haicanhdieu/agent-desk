import { z } from 'zod';

export const ProblemSchema = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  detail: z.string().optional(),
  instance: z.string().optional(),
  requestId: z.string().optional(),
  errors: z.array(z.object({ pointer: z.string(), detail: z.string(), reason: z.string().optional() })).optional(),
  /** How many runs are in progress; on a `runs-in-progress` problem, at least 1. */
  runsInProgress: z.number().int().min(1).optional(),
});
export type ProblemSchema = z.infer<typeof ProblemSchema>;

/** Problem `type` of the 409 answered when the user's token at the provider is rejected or cannot be refreshed: the user must connect that account again. */
export const PROVIDER_REAUTH_REQUIRED_PROBLEM_TYPE = 'provider-reauthorization-required';
/** Problem `type` of the 503 (or 429 when rate limited) answered when the provider could not be reached or is limiting requests: retry later. */
export const PROVIDER_UNAVAILABLE_PROBLEM_TYPE = 'provider-unavailable';
/** Problem `type` of the 409 answered when a change to a project's repository or board would affect runs that are in progress. */
export const RUNS_IN_PROGRESS_PROBLEM_TYPE = 'runs-in-progress';
/** Problem `type` of the 409 answered when a change selects a plugin that is switched off for the organization or the platform. */
export const PLUGIN_UNAVAILABLE_PROBLEM_TYPE = 'plugin_unavailable';
/** Problem `type` answered when a run needs a repository and the project has none connected. */
export const NO_REPOSITORY_PROBLEM_TYPE = 'no-repository';
