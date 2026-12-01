import type { ResourceVector } from './types';

/** What one run reserves: the project's runner size, or the platform default when the project has none. */
export function runnerSizeOrDefault(runner: ResourceVector | null, defaults: ResourceVector): ResourceVector {
  return runner ?? defaults;
}
