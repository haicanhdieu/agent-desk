import { z } from 'zod';
import { Id, Timestamp } from './common';
import { RunnerNetworkAccess, RunnerNetworkProfiles } from './network-access';
import { RunnerSizeSchema } from './resources';
import { SetupTestStatus } from './setup';

/** Longest runner name and description, in characters. */
export const RUNNER_NAME_MAX = 64;
export const RUNNER_DESCRIPTION_MAX = 200;

export const RunnerName = z.string().trim().min(1).max(RUNNER_NAME_MAX);
export type RunnerName = z.infer<typeof RunnerName>;

export const RunnerDescription = z.string().max(RUNNER_DESCRIPTION_MAX);
export type RunnerDescription = z.infer<typeof RunnerDescription>;

export const RUNNERS_MAX_PER_PROJECT = 20;

/** The runner's setup script version and its last setup test. */
export const RunnerSetupState = z.strictObject({
  version: z.number().int().nullable(),
  lastTest: z
    .strictObject({
      status: SetupTestStatus,
      exitCode: z.number().int().nullable(),
      finishedAt: Timestamp.nullable(),
      matchesCurrentScript: z.boolean(),
    })
    .nullable(),
});
export type RunnerSetupState = z.infer<typeof RunnerSetupState>;

/** A named runner of a project: its size, environment and setup script. Counts only, never names of spawners. */
export const RunnerDto = z.strictObject({
  id: Id,
  projectId: Id,
  name: z.string(),
  description: z.string().nullable(),
  isDefault: z.boolean(),
  /** The runner's own size; null when it follows the project's. */
  size: RunnerSizeSchema.nullable(),
  effectiveSize: RunnerSizeSchema,
  aboveMaximum: z.boolean(),
  variables: z.number().int(),
  secrets: z.number().int(),
  exposedSecrets: z.number().int().nonnegative(),
  setupState: RunnerSetupState,
  usage: z.strictObject({ rules: z.number().int(), blockingRuns: z.number().int() }),
  /** What the runner's pods may reach, per phase. */
  networkProfiles: RunnerNetworkProfiles,
  /** @deprecated The agent profile, for Runners pages opened before profiles. It goes with the old columns. */
  networkAccess: RunnerNetworkAccess,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type RunnerDto = z.infer<typeof RunnerDto>;

export const CreateRunnerRequest = z.object({
  name: RunnerName,
  description: RunnerDescription.nullable().optional(),
  /** Duplicate: copy the environment and setup script of this runner. */
  sourceRunnerId: Id.optional(),
});
export type CreateRunnerRequest = z.infer<typeof CreateRunnerRequest>;

export const UpdateRunnerRequest = z.object({
  name: RunnerName.optional(),
  description: RunnerDescription.nullable().optional(),
});
export type UpdateRunnerRequest = z.infer<typeof UpdateRunnerRequest>;

export const PutRunnerSizeRequest = z.object({ size: RunnerSizeSchema.nullable() });
export type PutRunnerSizeRequest = z.infer<typeof PutRunnerSizeRequest>;
